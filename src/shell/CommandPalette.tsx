// Command palette (§2.11, Ctrl+K): sections and prefixes (> / @ m: ! tag:), clickable prefix chips, streaming message
// search, workspace file search, models, prompts, assistants.
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Conversation, ModelInfo, SearchHit } from "../core/types";
import { folderName, relativeTime, shortModelName } from "../core/format";
import { call, errorText, isTauri } from "../core/tauri";
import { useStore } from "../state/createStore";
import { useConvStatus, useSettings, useUi } from "../state/hooks";
import { convStore, libraryStore, settingsStore, uiStore } from "../state/stores";
import { highlightMessage, setPalette } from "../state/ui";
import { markPromptUsed } from "../state/library";
import { newConversation, setActive, updateConversation } from "../state/actions";
import { searchConversations, searchMessages } from "../search/index";
import { useCatalog } from "../providers/hooks";
import { Icon, Kbd, Spinner, StatusDot, fuzzyScore, highlightMatch, type IconName } from "../ui";
import { Layer } from "../ui/registry/layers";
import { getCommand, getCommandContext, runCommand, useCommands, type CommandDef } from "../ui/registry/commands";
import { effectiveKeys } from "../ui/registry/keymap";
import { toast } from "../ui/registry/toastStore";
import {
  applyChip,
  applyMessageFilter,
  buildSections,
  emptyText,
  filterConvIds,
  flattenSections,
  MESSAGE_FILTER_HINTS,
  moveIndex,
  PALETTE_CHIPS,
  parsePaletteQuery,
  rankFuzzy,
  sectionsFor,
  type SectionId,
} from "./model/palette";
import { mostRecentWorkspace } from "./model/newTarget";
import { runFromPalette } from "./commands";
import { useNeedsYouIds } from "./hooks";
import { activeConv, missingSet, newWithAssistant, openFolderFlow } from "./services";
import { useShell } from "./store";
import { markTip, TIP_PALETTE } from "./SidebarFooter";

interface PItem {
  key: string;
  section: SectionId;
  title: string;
  /** text the highlight runs against (defaults to title) */
  match?: string;
  subtitle?: string;
  icon?: IconName;
  kbd?: string;
  convId?: string;
  /** pre-rendered title (message snippets) */
  node?: ReactNode;
  run: () => void;
}

export function CommandPalette() {
  const open = useUi((s) => s.palette.open);
  if (!open) return null;
  return (
    <Layer zIndex="palette" trapFocus onEscape={() => setPalette(false)}>
      <PalettePanel />
    </Layer>
  );
}

function close(): void {
  setPalette(false);
}

/** close first, then act once focus has returned to where it was (commands see the real context) */
function closeThen(fn: () => void): () => void {
  return () => {
    close();
    setTimeout(fn, 0);
  };
}

function PalettePanel() {
  const storeQuery = useUi((s) => s.palette.query);
  const [q, setQ] = useState(storeQuery);
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // external query changes (/help, Ctrl+Shift+F while open)
  const lastStore = useRef(storeQuery);
  useEffect(() => {
    if (storeQuery !== lastStore.current) {
      lastStore.current = storeQuery;
      setQ(storeQuery);
    }
  }, [storeQuery]);
  useEffect(() => {
    inputRef.current?.focus();
    if (!settingsStore.get().dismissedTips.includes(TIP_PALETTE)) markTip(TIP_PALETTE);
  }, []);

  const parsed = useMemo(() => parsePaletteQuery(q), [q]);
  const typed = q.trim().length > 0;
  const want = useMemo(() => new Set(sectionsFor(parsed)), [parsed]);

  const needsIds = useNeedsYouIds();
  const recentIds = useShell((s) => s.recent);
  const convById = useStore(convStore, (s) => s.byId);
  const activeId = useUi((s) => s.activeId);
  const commands = useCommands();
  const models = useCatalog((s) => (want.has("models") ? s.models : EMPTY_MODELS));
  const prompts = useStore(libraryStore, (s) => s.prompts);
  const assistants = useStore(libraryStore, (s) => s.assistants);
  const projects = useStore(libraryStore, (s) => s.projects);
  const filteredConvIds = useMemo(
    () => filterConvIds(convById, projects, parsed),
    [convById, projects, parsed],
  );
  const msg = useMessageSearch(want.has("messages") ? parsed.text : "", parsed.role, filteredConvIds);
  const files = useFileSearch(want.has("files") ? parsed.text : null);

  const convItem = (c: Conversation, section: SectionId): PItem => ({
    key: `conv:${c.id}`,
    section,
    title: c.title || "New chat",
    convId: c.id,
    subtitle: `${c.mode === "workspace" ? (c.workspace ? folderName(c.workspace) : "Workspace") : c.projectId && projects[c.projectId] ? projects[c.projectId].name : "Chat"} · ${relativeTime(c.updatedAt)}`,
    icon: c.mode === "workspace" ? "workspace" : "message",
    run: () => {
      close();
      void setActive(c.id);
    },
  });

  const sections = useMemo(() => {
    const input: Partial<Record<SectionId, PItem[]>> = {};
    const text = parsed.text;
    if (want.has("needs-you")) {
      const list = needsIds.map((id) => convById[id]).filter((c): c is Conversation => !!c);
      input["needs-you"] = rankFuzzy(list, text, (c) => [c.title], fuzzyScore).map((r) => convItem(r.item, "needs-you"));
    }
    if (want.has("recent")) {
      const list = recentIds.filter((id) => id !== activeId && convById[id] && !convById[id].archived).slice(0, 5);
      input.recent = list.map((id) => convItem(convById[id], "recent"));
    }
    if (want.has("conversations")) {
      const query = [...parsed.tags.map((t) => `tag:${t}`), text].filter(Boolean).join(" ");
      input.conversations = searchConversations(query, { limit: 40, convIds: filteredConvIds }).map((c) => convItem(c, "conversations"));
    }
    if (want.has("commands")) {
      const ctx = { ...getCommandContext(), focus: "other" as const };
      const visible = commands.filter((c) => !c.hidden && !c.external && (!c.when || safeWhen(c, ctx)));
      const slashMode = parsed.mode === "commands";
      const list = slashMode ? [...visible].sort((a, b) => Number(!!b.slash) - Number(!!a.slash)) : visible;
      input.commands = rankFuzzy(list, text, (c) => [c.title, ...(c.keywords ?? []), c.slash ? `/${c.slash.name}` : undefined, c.section], fuzzyScore).map(({ item: c }) => ({
        key: `cmd:${c.id}`,
        section: "commands" as const,
        title: c.title,
        subtitle: c.slash ? `/${c.slash.name}${c.slash.args ? ` ${c.slash.args}` : ""}` : c.section,
        icon: c.icon ?? "command",
        kbd: effectiveKeys(c.id)[0],
        run: closeThen(() => void runFromPalette(c.id)),
      }));
    }
    if (want.has("models")) {
      input.models = rankFuzzy(models, text, (m) => [m.name, m.id, m.ref, m.family], fuzzyScore)
        .slice(0, 60)
        .map(({ item: m }) => modelItem(m));
    }
    if (want.has("files")) input.files = files.items;
    if (want.has("prompts")) {
      const list = Object.values(prompts).sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.name.localeCompare(b.name));
      input.prompts = rankFuzzy(list, text, (p) => [p.name, p.shortcut ? `/${p.shortcut}` : undefined, ...p.tags, p.description, p.body.slice(0, 200)], fuzzyScore).map(({ item: p }) => ({
        key: `prompt:${p.id}`,
        section: "prompts" as const,
        title: p.name,
        subtitle: p.description || p.body.replace(/\s+/g, " ").slice(0, 80),
        icon: "book" as IconName,
        run: closeThen(() => {
          if (getCommand(`prompt.insert.${p.id}`)) void runCommand(`prompt.insert.${p.id}`);
          else {
            markPromptUsed(p.id);
            void runCommand("composer.insert", p.body);
          }
        }),
      }));
    }
    if (want.has("assistants")) {
      const list = Object.values(assistants).sort((a, b) => Number(!!b.builtIn) - Number(!!a.builtIn) || a.name.localeCompare(b.name));
      input.assistants = rankFuzzy(list, text, (a) => [a.name, a.description], fuzzyScore).map(({ item: a }) => ({
        key: `asst:${a.id}`,
        section: "assistants" as const,
        title: `${a.emoji} ${a.name}`,
        match: a.name,
        subtitle: a.description,
        run: closeThen(() => newWithAssistant(a.id)),
      }));
    }
    if (want.has("messages")) input.messages = msg.items;
    const single = parsed.mode !== "all" ? sectionsFor(parsed)[0] : null;
    return buildSections(input, typed, single ? { [single]: 50 } : undefined);
    // convItem/modelItem are pure over their inputs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed, want, typed, needsIds, recentIds, convById, activeId, commands, models, prompts, assistants, projects, filteredConvIds, msg.items, files.items]);

  const flat = useMemo(() => flattenSections(sections), [sections]);
  const prevQ = useRef(q);
  useEffect(() => {
    if (prevQ.current !== q) {
      prevQ.current = q;
      setIndex(flat.length ? 0 : -1);
      return;
    }
    setIndex((cur) => {
      if (!flat.length) return -1;
      if (cur < 0) return 0;
      return Math.min(cur, flat.length - 1);
    });
  }, [q, flat.length]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => moveIndex(i, flat.length, e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const it = flat[index];
      if (it) it.run();
    }
  };

  const status = parsed.mode === "messages" && parsed.text ? msg.status : parsed.mode === "files" ? files.status : null;
  let i = -1;
  return (
    <div className="sh-palette-wrap">
      <div className="ui-scrim" aria-hidden="true" onClick={close} />
      <div className="sh-palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="sh-palette-input">
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search chats, commands, models… (> messages, / commands, @ files)"
            aria-label="Search"
            aria-controls="sh-palette-list"
            aria-activedescendant={index >= 0 ? `sh-pal-${index}` : undefined}
            role="combobox"
            aria-expanded="true"
            spellCheck={false}
          />
          {q && (
            <button type="button" className="sh-palette-clear" aria-label="Clear" onClick={() => setQ("")}>
              <Icon name="x" size={14} />
            </button>
          )}
        </div>
        <div className="sh-palette-chips" role="toolbar" aria-label="Filters">
          {PALETTE_CHIPS.map((c) => (
            <button
              key={c.prefix}
              type="button"
              className={`sh-palette-chip${(c.prefix === "tag:" ? parsed.tags.length > 0 : parsed.mode !== "all" && q.trimStart().toLowerCase().startsWith(c.prefix)) ? " is-on" : ""}`}
              onClick={() => {
                setQ(applyChip(q, c.prefix));
                inputRef.current?.focus();
              }}
            >
              {c.label} <span className="sh-mono">{c.prefix}</span>
            </button>
          ))}
        </div>
        {parsed.mode === "messages" && (
          <div className="sh-palette-subchips" role="toolbar" aria-label="Message search filters">
            <span>Filter:</span>
            {MESSAGE_FILTER_HINTS.map((h) => {
              const active =
                (h.prefix === "role:user" && parsed.role === "user") ||
                (h.prefix === "role:assistant" && parsed.role === "assistant") ||
                (h.prefix === "model:" && !!parsed.model) ||
                (h.prefix === "project:" && !!parsed.project);
              return (
                <button
                  key={h.prefix}
                  type="button"
                  className={`sh-palette-subchip${active ? " is-on" : ""}`}
                  onClick={() => {
                    setQ(applyMessageFilter(q, h.prefix));
                    inputRef.current?.focus();
                  }}
                >
                  {h.label}
                </button>
              );
            })}
          </div>
        )}
        <div className="sh-palette-list" id="sh-palette-list" role="listbox" ref={listRef} aria-label="Results">
          {status && <div className="sh-palette-status">{status}</div>}
          {sections.map((s) => (
            <div key={s.id} role="group" aria-label={s.title} className="sh-palette-section">
              <div className="sh-palette-section-title">{s.title}</div>
              {s.items.map((it) => {
                i++;
                const idx = i;
                return <PaletteRow key={it.key} item={it} index={idx} active={idx === index} query={parsed.text} onHover={setIndex} />;
              })}
            </div>
          ))}
          {!flat.length && !status && (
            <div className="sh-palette-empty">
              {parsed.mode === "files" && !files.root ? (
                <>
                  Open a folder to search files ·{" "}
                  <button type="button" className="sh-link" onClick={closeThen(() => void openFolderFlow())}>
                    Open folder…
                  </button>
                </>
              ) : (
                emptyText(parsed, q)
              )}
            </div>
          )}
        </div>
        <div className="sh-palette-foot">
          <span>
            <Kbd keys="Up" />
            <Kbd keys="Down" /> navigate
          </span>
          <span>
            <Kbd keys="Enter" /> open
          </span>
          <span>
            <Kbd keys="Esc" /> close
          </span>
          {parsed.mode === "all" && <span className="sh-muted">&gt; search message contents</span>}
        </div>
      </div>
    </div>
  );
}

function safeWhen(c: CommandDef, ctx: ReturnType<typeof getCommandContext>): boolean {
  try {
    return !c.when || c.when(ctx);
  } catch {
    return false;
  }
}

const EMPTY_MODELS: ModelInfo[] = [];

function modelItem(m: ModelInfo): PItem {
  const ctx = m.caps.contextLength ?? m.context_length;
  return {
    key: `model:${m.ref}`,
    section: "models",
    title: shortModelName(m.ref, m.name),
    match: m.name,
    subtitle: `${m.providerId}${ctx ? ` · ${Math.round(ctx / 1000)}k` : ""}${m.free ? " · free" : ""}`,
    icon: "cpu",
    run: () => {
      close();
      const c = activeConv();
      if (c) {
        updateConversation(c.id, (x) => (x.model === m.ref ? x : { ...x, model: m.ref }), { touch: false });
        toast.show({ text: `This chat now uses ${shortModelName(m.ref, m.name)}`, tone: "ok" });
      } else {
        newConversation({ mode: uiStore.get().view, model: m.ref }, { activate: true });
      }
    },
  };
}

const PaletteRow = memo(function PaletteRow({ item, index, active, query, onHover }: { item: PItem; index: number; active: boolean; query: string; onHover: (i: number) => void }) {
  return (
    <div
      id={`sh-pal-${index}`}
      data-i={index}
      role="option"
      aria-selected={active}
      className={`sh-palette-item${active ? " is-active" : ""}`}
      onMouseMove={() => !active && onHover(index)}
      onMouseDown={(e) => e.preventDefault()}
      onClick={item.run}
    >
      {item.icon ? <Icon name={item.icon} size={16} className="sh-palette-icon" /> : <span className="sh-palette-icon" />}
      <span className="sh-palette-main">
        <span className="sh-palette-title sh-ellipsis">{item.node ?? (query ? highlightMatch(item.match ?? item.title, query) : item.title)}</span>
        {item.subtitle && <span className="sh-palette-sub sh-ellipsis">{item.subtitle}</span>}
      </span>
      {item.convId && <ConvGlyph id={item.convId} />}
      {item.kbd && <Kbd keys={item.kbd} />}
    </div>
  );
});

function ConvGlyph({ id }: { id: string }) {
  const s = useConvStatus(id);
  return s === "idle" ? null : <StatusDot status={s} />;
}

/* ───────────────────────── message search (worker, streaming) */

function snippetNode(h: SearchHit): ReactNode {
  const a = h.snippet.slice(0, h.matchStart);
  const b = h.snippet.slice(h.matchStart, h.matchStart + h.matchLength);
  const c = h.snippet.slice(h.matchStart + h.matchLength);
  return (
    <>
      {a}
      <mark className="ui-hl">{b}</mark>
      {c}
    </>
  );
}

function useMessageSearch(text: string, role?: "user" | "assistant", convIds?: string[]): { items: PItem[]; status: ReactNode } {
  const [state, setState] = useState<{ key: string; hits: SearchHit[]; done: boolean; error: string | null }>({ key: "", hits: [], done: true, error: null });
  const [attempt, setAttempt] = useState(0);
  const convKey = convIds ? convIds.join(",") : "*";
  const searchKey = `${text.trim()}|${role ?? ""}|${convKey}`;
  useEffect(() => {
    const t = text.trim();
    if (!t) {
      setState({ key: "", hits: [], done: true, error: null });
      return;
    }
    let alive = true;
    let handle: { cancel(): void } | null = null;
    const timer = setTimeout(() => {
      setState({ key: searchKey, hits: [], done: false, error: null });
      const h = searchMessages(t, { limit: 100, role, convIds }, (hits) => {
        if (alive) setState((s) => (s.key === searchKey ? { ...s, hits: [...s.hits, ...hits] } : s));
      });
      handle = h;
      h.done.then(
        () => alive && setState((s) => (s.key === searchKey ? { ...s, done: true } : s)),
        (e) => alive && setState((s) => (s.key === searchKey ? { ...s, done: true, error: errorText(e) } : s)),
      );
    }, 180);
    return () => {
      alive = false;
      clearTimeout(timer);
      handle?.cancel();
    };
    // convKey captures convIds contents
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchKey, attempt]);
  const convs = convStore.get().byId;
  const items = useMemo<PItem[]>(
    () =>
      state.hits.map((h) => ({
        key: `msg:${h.msgId}`,
        section: "messages" as const,
        title: h.snippet,
        node: snippetNode(h),
        convId: h.convId,
        subtitle: `${convs[h.convId]?.title || "Chat"} · ${h.role} · ${relativeTime(h.createdAt)}`,
        icon: (h.role === "user" ? "user" : "bot") as IconName,
        run: () => {
          close();
          highlightMessage(h.convId, h.msgId);
        },
      })),
    // convs read at hit time
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.hits],
  );
  let status: ReactNode = null;
  if (state.error)
    status = (
      <>
        Search failed ·{" "}
        <button type="button" className="sh-link" onClick={() => setAttempt((n) => n + 1)}>
          Retry
        </button>
      </>
    );
  else if (!state.done || (text.trim() && state.key !== searchKey))
    status = (
      <>
        <Spinner size={12} /> Searching… {state.hits.length.toLocaleString()} found
      </>
    );
  return { items, status };
}

/* ───────────────────────── file search (list_files_json of the active / last workspace) */

function useFileSearch(text: string | null): { items: PItem[]; status: ReactNode; root: string | null } {
  const activeWs = useUi((s) => {
    const c = s.activeId ? convStore.get().byId[s.activeId] : undefined;
    return c?.mode === "workspace" ? c.workspace ?? null : null;
  });
  const workspaces = useSettings((s) => s.workspaces);
  const root = activeWs ?? mostRecentWorkspace(workspaces, missingSet())?.path ?? null;
  const [state, setState] = useState<{ key: string; files: string[]; loading: boolean; error: string | null }>({ key: "", files: [], loading: false, error: null });
  useEffect(() => {
    if (text === null || !root || !isTauri()) return;
    const key = `${root}|${text}`;
    let alive = true;
    const timer = setTimeout(() => {
      setState((s) => ({ ...s, key, loading: true, error: null }));
      call<string[]>("list_files_json", { root, query: text, limit: 30 })
        .then((files) => alive && setState({ key, files, loading: false, error: null }))
        .catch((e) => alive && setState({ key, files: [], loading: false, error: errorText(e) }));
    }, 100);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [text, root]);
  const items = useMemo<PItem[]>(() => {
    if (text === null || !root) return [];
    const sep = root.includes("\\") ? "\\" : "/";
    return state.files.map((rel) => {
      const abs = /^[a-zA-Z]:[\\/]|^[\\/]/.test(rel) ? rel : `${root.replace(/[\\/]+$/, "")}${sep}${rel.replace(/[\\/]/g, sep)}`;
      const name = rel.split(/[\\/]/).pop() ?? rel;
      return {
        key: `file:${abs}`,
        section: "files" as const,
        title: name,
        subtitle: rel,
        icon: "file" as IconName,
        run: closeThen(() => {
          void runCommand("files.preview", abs).then((ok) => {
            if (!ok) toast.show({ text: `Can't preview ${name} here`, tone: "warn" });
          });
        }),
      };
    });
  }, [state.files, text, root]);
  let status: ReactNode = null;
  if (text !== null && root) {
    if (state.error) status = `Search failed: ${state.error}`;
    else if (state.loading && !state.files.length) status = (
      <>
        <Spinner size={12} /> Searching {folderName(root)}…
      </>
    );
  }
  return { items, status, root };
}
