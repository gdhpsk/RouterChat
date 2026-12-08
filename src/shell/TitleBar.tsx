// Title bar (§2.2): drag region, breadcrumb, needs-you pill, remote badge slot, context ring + usage popover,
// chat menu, inspector toggle and caption buttons.
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { ChatMessage, Conversation } from "../core/types";
import { fmtCost, fmtTokens, shortModelName } from "../core/format";
import { isTauri } from "../core/tauri";
import { engine, hasEngine } from "../core/engine";
import { useConversation, useSettings, useUi } from "../state/hooks";
import { useStore, shallowEqual } from "../state/createStore";
import { convStore, libraryStore, msgStore } from "../state/stores";
import { closePage } from "../state/ui";
import { setActive } from "../state/actions";
import { useModel } from "../providers/hooks";
import { Badge, Button, Combo, Icon, IconButton, Menu, Popover, ProgressRing, Tooltip } from "../ui";
import { Slot } from "../ui/registry/slots";
import { effectiveKeys } from "../ui/registry/keymap";
import { usePanes } from "../ui/registry/panes";
import { buildBreadcrumb, type Crumb } from "./model/breadcrumb";
import { contextTone } from "./model/attention";
import { plural, wsKey } from "./model/common";
import { buildChatMenu } from "./chatMenu";
import { openAgents, openPaneInView, toggleInspector, toggleSidebar } from "./commands";
import { useNeedsYouIds } from "./hooks";
import { renameConversation, setTags } from "./services";
import { patchShell, useShell } from "./store";
import { useUnseenPaneActivity } from "./paneActivity";

const kbd = (id: string) => effectiveKeys(id)[0];

export const TitleBar = memo(function TitleBar(p: { compact: boolean }) {
  const activeId = useUi((s) => s.activeId);
  const pageKind = useUi((s) => s.page.kind);
  const view = useUi((s) => s.view);
  const sidebarOpen = useUi((s) => s.sidebar.open);
  const railOpen = useShell((s) => s.railOpen);
  const inspectorOpen = useUi((s) => s.inspector.open[s.view]);
  const conv = useConversation(pageKind === "app" ? activeId : null);
  const panes = usePanes(view);
  const unseen = useUnseenPaneActivity(view, activeId, inspectorOpen);
  return (
    <header className="sh-titlebar" data-tauri-drag-region>
      {pageKind === "app" && (
        <IconButton
          icon="panel-left"
          label="Toggle sidebar"
          kbd={kbd("app.toggleSidebar")}
          active={p.compact ? railOpen : sidebarOpen}
          onClick={toggleSidebar}
          tooltipSide="bottom"
        />
      )}
      {(!p.compact || pageKind !== "app") && (
        <div className="sh-brand" data-tauri-drag-region>
          <span className="sh-brand-mark" aria-hidden="true" />
          <span data-tauri-drag-region>RouterChat</span>
        </div>
      )}
      {conv && <Breadcrumb conv={conv} />}
      {!conv && pageKind !== "app" && <span className="sh-crumb-page" data-tauri-drag-region>{pageTitle(pageKind)}</span>}
      <div className="sh-titlebar-spacer" data-tauri-drag-region />
      <NeedsYouPill />
      <Slot id="remote-badge" props={{}} />
      {conv && <ContextRing conv={conv} />}
      {conv && <ChatMenuButton convId={conv.id} />}
      {pageKind === "app" && panes.length > 0 && (
        <IconButton
          icon="panel-right"
          label="Toggle inspector"
          kbd={kbd("app.toggleInspector")}
          active={inspectorOpen}
          badge={unseen && !inspectorOpen ? "dot" : undefined}
          onClick={toggleInspector}
          tooltipSide="bottom"
        />
      )}
      <WindowControls />
    </header>
  );
});

function pageTitle(kind: string): string {
  return kind === "settings" ? "Settings" : kind === "library" ? "Library" : kind === "onboarding" ? "Welcome" : "";
}

/* ───────────────────────── breadcrumb */

function Breadcrumb({ conv }: { conv: Conversation }) {
  const projectName = useStore(libraryStore, (s) => (conv.projectId ? s.projects[conv.projectId]?.name ?? null : null));
  const git = useShell((s) => (conv.workspace ? s.git[wsKey(conv.workspace)] : undefined));
  const missing = useShell((s) => (conv.workspace ? s.folders[wsKey(conv.workspace)] === false : false));
  const defaultPrompt = useSettings((s) => s.defaultSystemPrompt);
  const renaming = useShell((s) => s.renaming);
  const crumbs = useMemo(
    () => buildBreadcrumb({ conv, projectName, git: git ?? null, folderMissing: missing, defaultSystemPrompt: defaultPrompt }),
    [conv, projectName, git, missing, defaultPrompt],
  );
  return (
    <nav className="sh-crumbs" aria-label="Conversation" data-tauri-drag-region>
      {crumbs.map((c, i) => (
        <span key={c.kind} className="sh-crumb" data-tauri-drag-region>
          {i > 0 && <Icon name="chevron-right" size={12} className="sh-crumb-sep" />}
          <CrumbView crumb={c} conv={conv} renaming={renaming} />
        </span>
      ))}
    </nav>
  );
}

function CrumbView({ crumb, conv, renaming }: { crumb: Crumb; conv: Conversation; renaming: boolean }) {
  switch (crumb.kind) {
    case "mode":
      return (
        <span className="sh-crumb-badges" data-tauri-drag-region>
          <Badge tone={crumb.label === "Workspace" ? "accent" : "neutral"}>{crumb.label}</Badge>
          {crumb.incognito && (
            <Badge tone="warn">
              <Icon name="eye-off" size={12} /> Incognito · not saved
            </Badge>
          )}
        </span>
      );
    case "project":
      return (
        <button type="button" className="sh-crumb-btn" onClick={() => patchShell({ projectEditor: { projectId: crumb.projectId } })} title="Project settings">
          {crumb.label}
        </button>
      );
    case "workspace":
      return (
        <button type="button" className={`sh-crumb-btn${crumb.missing ? " sh-crumb-btn--warn" : ""}`} onClick={() => patchShell({ workspaceSettings: crumb.path })} title={crumb.path}>
          {crumb.label}
          {crumb.missing ? (
            <span className="sh-crumb-meta sh-warn">
              <Icon name="warning" size={12} /> Folder not found
            </span>
          ) : crumb.branchLabel ? (
            <span className="sh-crumb-meta">
              <Icon name="git-branch" size={12} /> {crumb.branchLabel}
            </span>
          ) : null}
        </button>
      );
    case "title":
      return <TitleCrumb crumb={crumb} conv={conv} renaming={renaming} />;
  }
}

function TitleCrumb({ crumb, conv, renaming }: { crumb: Extract<Crumb, { kind: "title" }>; conv: Conversation; renaming: boolean }) {
  const [draft, setDraft] = useState(crumb.label);
  const anchor = useRef<HTMLSpanElement>(null);
  const tagsOpen = useShell((s) => s.tagsOpen);
  useEffect(() => {
    if (renaming) setDraft(conv.title);
  }, [renaming, conv.title]);
  const finish = (save: boolean) => {
    if (save) renameConversation(conv.id, draft);
    patchShell({ renaming: false });
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    }
  };
  return (
    <span className="sh-crumb-title" ref={anchor} data-tauri-drag-region>
      {renaming ? (
        <input
          className="sh-rename-input"
          aria-label="Chat title"
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          onBlur={() => finish(true)}
          onFocus={(e) => e.currentTarget.select()}
        />
      ) : (
        <button type="button" className="sh-crumb-btn sh-crumb-btn--title" onClick={() => patchShell({ renaming: true })} title="Rename (F2)">
          <span className="sh-ellipsis">{crumb.label}</span>
          <Icon name="edit" size={12} className="sh-crumb-edit" />
        </button>
      )}
      {crumb.hasInstructions && !renaming && (
        <Tooltip content="This chat has its own instructions · click to edit">
          <button type="button" className="sh-instr" onClick={() => openPaneInView("tune")}>
            <Icon name="edit" size={12} /> Custom instructions
          </button>
        </Tooltip>
      )}
      {!renaming &&
        crumb.tags.map((t) => (
          <button key={t} type="button" className="sh-tag" onClick={() => patchShell({ tagsOpen: true })}>
            {t}
          </button>
        ))}
      {!renaming && crumb.extraTags > 0 && (
        <button type="button" className="sh-tag" onClick={() => patchShell({ tagsOpen: true })}>
          +{crumb.extraTags}
        </button>
      )}
      <Popover open={tagsOpen} onOpenChange={(o) => patchShell({ tagsOpen: o })} anchorRef={anchor} placement="bottom-start" width={320} label="Tags">
        <TagsEditor conv={conv} />
      </Popover>
    </span>
  );
}

function allTags(byId: Record<string, Conversation>): string[] {
  const set = new Set<string>();
  for (const id in byId) for (const t of byId[id].tags ?? []) set.add(t);
  return [...set].sort((a, b) => a.localeCompare(b));
}

function TagsEditor({ conv }: { conv: Conversation }) {
  const tags = useStore(convStore, (s) => allTags(s.byId), shallowEqual);
  return (
    <div className="sh-tags-editor">
      <div className="sh-pop-title">Tags</div>
      <Combo
        multiple
        allowCustom
        value={conv.tags ?? []}
        onChange={(v) => setTags(conv.id, Array.isArray(v) ? v : [v])}
        options={tags.map((t) => ({ value: t }))}
        placeholder="Add tags…"
        searchPlaceholder="Find or create a tag"
        ariaLabel="Tags"
      />
      <p className="sh-muted sh-small">Filter by tag from the sidebar ⫶ menu or with tag:name in the palette.</p>
    </div>
  );
}

/* ───────────────────────── needs-you pill */

function NeedsYouPill() {
  const ids = useNeedsYouIds();
  const pageKind = useUi((s) => s.page.kind);
  const activeId = useUi((s) => s.activeId);
  const list = pageKind === "app" ? ids.filter((id) => id !== activeId) : ids;
  if (!list.length) return null;
  const review = () => {
    if (list.length === 1) {
      closePage();
      void setActive(list[0]);
    } else openAgents();
  };
  return (
    <button type="button" className="sh-needs-pill" onClick={review} aria-live="polite">
      <span className="sh-diamond" aria-hidden="true" />
      {plural(list.length, "chat")} {list.length === 1 ? "needs" : "need"} you · <span className="sh-needs-review">Review</span>
    </button>
  );
}

/* ───────────────────────── context ring + usage popover */

function ContextRing({ conv }: { conv: Conversation }) {
  const model = useModel(conv.model);
  const open = useShell((s) => s.usageOpen);
  const setOpen = (o: boolean) => patchShell({ usageOpen: o });
  const ref = useRef<HTMLButtonElement>(null);
  const ctxLen = model?.caps.contextLength ?? model?.context_length;
  const ratio = ctxLen ? Math.min(1, conv.lastContextTokens / ctxLen) : 0;
  const tone = contextTone(ratio);
  const cost = fmtCost(conv.totalCost);
  if (!conv.messageCount) return null;
  return (
    <>
      <button ref={ref} type="button" className={`sh-ring sh-ring--${tone}`} onClick={() => setOpen(!open)} aria-haspopup="dialog" aria-expanded={open} title="Usage">
        {ctxLen ? <ProgressRing value={ratio} size={16} tone={tone} label={`Context ${Math.round(ratio * 100)}% full`} /> : null}
        <span>
          {ctxLen ? `${Math.round(ratio * 100)}%` : ""}
          {ctxLen && cost ? " · " : ""}
          {cost}
        </span>
      </button>
      <Popover open={open} onOpenChange={setOpen} anchorRef={ref} placement="bottom-end" width={320} label="Usage">
        <UsagePanel conv={conv} contextLength={ctxLen} modelName={model ? shortModelName(model.ref, model.name) : shortModelName(conv.model)} onClose={() => setOpen(false)} />
      </Popover>
    </>
  );
}

interface UsageSummary {
  input: number;
  output: number;
  cached: number;
  reasoning: number;
  estimated: boolean;
  byModel: { ref: string; cost: number }[];
}

const EMPTY_MSGS: Record<string, ChatMessage> = {};

function summarize(byId: Record<string, ChatMessage>): UsageSummary {
  const s: UsageSummary = { input: 0, output: 0, cached: 0, reasoning: 0, estimated: false, byModel: [] };
  const per = new Map<string, number>();
  for (const id in byId) {
    const st = byId[id].stats;
    if (!st || byId[id].role !== "assistant") continue;
    s.input += st.promptTokens ?? 0;
    s.output += st.completionTokens ?? 0;
    s.cached += st.cachedTokens ?? 0;
    s.reasoning += st.reasoningTokens ?? 0;
    if (st.costEstimated) s.estimated = true;
    const ref = st.ref ?? st.model ?? "unknown";
    per.set(ref, (per.get(ref) ?? 0) + (st.cost ?? 0));
  }
  s.byModel = [...per.entries()].map(([ref, cost]) => ({ ref, cost })).sort((a, b) => b.cost - a.cost);
  return s;
}

function UsagePanel({ conv, contextLength, modelName, onClose }: { conv: Conversation; contextLength?: number; modelName: string; onClose: () => void }) {
  const byId = useStore(msgStore, (s) => s.byConv[conv.id]?.byId ?? EMPTY_MSGS);
  const sum = useMemo(() => summarize(byId), [byId]);
  const pct = contextLength ? Math.round((conv.lastContextTokens / contextLength) * 100) : null;
  const running = hasEngine() && engine().isRunning(conv.id);
  return (
    <div className="sh-usage">
      <div className="sh-pop-title">This chat</div>
      <dl className="sh-usage-grid">
        <dt>Input</dt>
        <dd>{fmtTokens(sum.input)}</dd>
        <dt>Output</dt>
        <dd>{fmtTokens(sum.output)}</dd>
        <dt>Cached</dt>
        <dd>{fmtTokens(sum.cached)}</dd>
        <dt>Reasoning</dt>
        <dd>{fmtTokens(sum.reasoning)}</dd>
        <dt>Cost</dt>
        <dd>{fmtCost(conv.totalCost, sum.estimated) || "$0"}</dd>
        <dt>Context</dt>
        <dd>{pct !== null ? `${pct}% of ${fmtTokens(contextLength)} (${modelName})` : `${fmtTokens(conv.lastContextTokens)} tokens`}</dd>
      </dl>
      {sum.byModel.length > 1 && (
        <>
          <div className="sh-pop-subtitle">Cost by model</div>
          <ul className="sh-usage-models">
            {sum.byModel.map((m) => (
              <li key={m.ref}>
                <span className="sh-ellipsis">{shortModelName(m.ref)}</span>
                <span>{fmtCost(m.cost) || "$0"}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="sh-pop-actions">
        <Button
          size="sm"
          icon="archive"
          disabled={running || !hasEngine()}
          onClick={() => {
            onClose();
            void engine().compact(conv.id);
          }}
        >
          Compact now
        </Button>
        <Button
          size="sm"
          variant="ghost"
          iconRight="chevron-right"
          onClick={() => {
            onClose();
            openPaneInView("info");
          }}
        >
          Open Info
        </Button>
      </div>
    </div>
  );
}

/* ───────────────────────── chat menu */

function ChatMenuButton({ convId }: { convId: string }) {
  const [open, setOpen] = useState(false);
  const conv = useConversation(convId);
  const items = useMemo(
    () => (open ? buildChatMenu(convId, { onRename: () => patchShell({ renaming: true }), onTags: () => patchShell({ tagsOpen: true }) }) : []),
    // rebuild on open and when the conversation changes while open
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, convId, conv],
  );
  return (
    <Menu items={items} open={open} onOpenChange={setOpen} placement="bottom-end" width={260} trigger={<IconButton icon="more-horizontal" label="Chat menu" tooltipSide="bottom" />} />
  );
}

/* ───────────────────────── caption buttons */

function WindowControls() {
  const [max, setMax] = useState(false);
  const enabled = isTauri();
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let unlisten: (() => void) | null = null;
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const w = getCurrentWindow();
      const sync = () => void w.isMaximized().then((m) => alive && setMax(m)).catch(() => {});
      sync();
      const u = await w.onResized(sync).catch(() => null);
      if (!alive) u?.();
      else unlisten = u;
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [enabled]);
  if (!enabled) return null;
  const act = (f: "minimize" | "toggleMaximize" | "close") => () => {
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      const w = getCurrentWindow();
      // close(): Rust decides hide-to-tray vs quit (§3.12); there is no JS close handler
      void (f === "minimize" ? w.minimize() : f === "toggleMaximize" ? w.toggleMaximize() : w.close());
    });
  };
  return (
    <div className="sh-caption">
      <button type="button" className="sh-caption-btn" aria-label="Minimize" onClick={act("minimize")}>
        <Icon name="minimize" size={16} />
      </button>
      <button type="button" className="sh-caption-btn" aria-label={max ? "Restore" : "Maximize"} onClick={act("toggleMaximize")}>
        <Icon name={max ? "restore" : "maximize"} size={16} />
      </button>
      <button type="button" className="sh-caption-btn sh-caption-btn--close" aria-label="Close" onClick={act("close")}>
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}
