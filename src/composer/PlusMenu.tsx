// "+" menu (§2.6): files, folder context, Web, Connectors, computer use, prompt library, assistant, image mode.
import { memo, useEffect, useRef, useState } from "react";
import type { Conversation, McpServerConfig, McpServerState, ModelInfo } from "../core/types";
import { isTauri } from "../core/tauri";
import { useStore } from "../state/createStore";
import { libraryStore, mcpStore } from "../state/stores";
import { openLibrary, openSettings } from "../state/ui";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { Menu, type MenuItem } from "../ui/Menu";
import { Popover } from "../ui/Popover";
import { Switch } from "../ui/Switch";
import { Slot } from "../ui/registry/slots";
import { effectiveKeys } from "../ui/registry/keymap";
import { fuzzyScore } from "../ui/fuzzy";
import { setConnectors, setImageMode, toggleComputer, toggleConnectorFor, toggleWeb } from "./actions";
import { resolveConnectors } from "./logic/permission";
import { isImageMode } from "./logic/imageMode";

export interface PlusMenuProps {
  conv: Conversation;
  model: ModelInfo | undefined;
  servers: McpServerConfig[];
  onAttach: () => void;
  onFolderContext: () => void;
  onPromptPicked: (templateId: string) => void;
  /** incremented to open the Connectors popover (/mcp) */
  connectorsSignal: number;
  compareActive?: boolean;
  canCompare?: boolean;
  onToggleCompare?: () => void;
  canToggleDecision?: boolean;
  decisionActive?: boolean;
  onToggleDecision?: () => void;
}

function statusText(s: McpServerConfig, st: McpServerState | undefined): string {
  if (!s.enabled) return "disabled";
  if (!st || st.status === "off") return "off";
  if (st.status === "connected") return `${st.tools.length} tool${st.tools.length === 1 ? "" : "s"}`;
  return st.status;
}

export const PlusMenu = memo(function PlusMenu(p: PlusMenuProps): JSX.Element {
  const states = useStore(mcpStore, (s) => s.states);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pop, setPop] = useState<null | "prompts" | "assistant" | "connectors">(null);
  const conv = p.conv;
  const selected = resolveConnectors(conv.tools.connectors, p.servers);
  const connectorError = selected.some((id) => states[id]?.status === "error");
  const webCap = !!p.model?.caps.webSearch || conv.tools.web;
  const imageCap = !!p.model?.caps.output.includes("image");
  const imageOn = isImageMode(conv.params);
  const assistantName = useStore(libraryStore, (s) => (conv.assistantId ? s.assistants[conv.assistantId]?.name : undefined));

  const lastSignal = useRef(p.connectorsSignal);
  useEffect(() => {
    if (p.connectorsSignal !== lastSignal.current) {
      lastSignal.current = p.connectorsSignal;
      setPop("connectors");
    }
  }, [p.connectorsSignal]);

  const connectorItems: MenuItem[] = p.servers.length
    ? [
        ...p.servers.map<MenuItem>((s) => ({
          id: `mcp:${s.id}`,
          type: "toggle",
          label: s.name,
          hint: statusText(s, states[s.id]),
          checked: selected.includes(s.id),
          disabled: !s.enabled,
          keepOpen: true,
          badge: states[s.id]?.status === "error" ? <Icon name="warning" size={12} className="cp-warn-icon" /> : undefined,
          onSelect: () => toggleConnectorFor(conv.id, s.id),
        })),
        { id: "mcp-sep", type: "separator" },
        { id: "mcp-all", label: conv.tools.connectors === "all" ? "Use selected only" : "Use all connectors", icon: "plug", onSelect: () => setConnectors(conv.id, conv.tools.connectors === "all" ? selected : "all") },
        { id: "mcp-manage", label: "Manage connectors…", icon: "settings", onSelect: () => openSettings("connectors") },
      ]
    : [{ id: "mcp-add", label: "Add a connector…", icon: "plus", hint: "GitHub, databases, browsers…", onSelect: () => openSettings("connectors") }];

  const items: MenuItem[] = [
    { id: "files", label: "Add files or photos…", icon: "paperclip", kbd: effectiveKeys("composer.attach")[0], onSelect: p.onAttach },
    ...(conv.mode === "chat"
      ? [{ id: "folder", label: "Add folder context…", icon: "folder", hint: "A file list plus chosen files, read-only", disabled: !isTauri(), onSelect: p.onFolderContext } satisfies MenuItem]
      : []),
    { id: "sep1", type: "separator" },
    ...(webCap ? [{ id: "web", type: "toggle", label: "Web search", icon: "globe", checked: conv.tools.web, keepOpen: true, onSelect: () => toggleWeb(conv.id) } satisfies MenuItem] : []),
    {
      id: "connectors",
      type: "submenu",
      label: "Connectors",
      icon: "plug",
      hint: selected.length ? `${selected.length} on` : undefined,
      badge: connectorError ? <Icon name="warning" size={12} className="cp-warn-icon" /> : undefined,
      items: connectorItems,
    },
    { id: "computer", type: "toggle", label: "Use my computer", icon: "monitor", checked: conv.tools.computer, onSelect: () => toggleComputer(conv.id) },
    { id: "sep2", type: "separator" },
    { id: "prompts", label: "Prompt library", icon: "book", hint: "Insert a saved prompt", onSelect: () => setPop("prompts") },
    { id: "assistant", label: `Assistant: ${assistantName ?? "Default"}`, icon: "bot", onSelect: () => setPop("assistant") },
    ...(imageCap || imageOn
      ? [{ id: "image", type: "toggle", label: "Image mode", icon: "image", hint: "Ask the model for images", checked: imageOn, keepOpen: true, onSelect: () => setImageMode(conv.id, !imageOn) } satisfies MenuItem]
      : []),
    ...(p.canToggleDecision
      ? [
          {
            id: "decisions",
            type: "toggle",
            label: "Decisions rubric",
            icon: "list-check",
            hint: "Evaluate inputs with a structured rubric",
            checked: !!p.decisionActive,
            onSelect: () => p.onToggleDecision?.(),
          } satisfies MenuItem,
        ]
      : []),
    ...(p.canCompare || p.compareActive
      ? [
          {
            id: "compare",
            type: "toggle",
            label: "Compare models",
            icon: "split",
            hint: "Run 2–4 models side by side",
            checked: !!p.compareActive,
            onSelect: () => p.onToggleCompare?.(),
          } satisfies MenuItem,
        ]
      : []),
  ];

  return (
    <>
      <Menu
        items={items}
        placement="top-start"
        width={300}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        trigger={<IconButton ref={btnRef} icon="plus" label="Add files, tools and more" size="sm" badge={connectorError ? "warn" : undefined} className="cp-plus" />}
      />
      <Popover open={pop === "prompts"} onOpenChange={(o) => !o && setPop(null)} anchorRef={btnRef} placement="top-start" width={340} label="Prompt library" className="cp-lib-pop">
        <div className="cp-lib-head">Prompt library</div>
        <Slot
          id="prompt-picker"
          props={{
            onPick: (id: string) => {
              setPop(null);
              p.onPromptPicked(id);
            },
          }}
          fallback={
            <PromptListFallback
              onPick={(id) => {
                setPop(null);
                p.onPromptPicked(id);
              }}
            />
          }
        />
        <button
          type="button"
          className="cp-lib-foot"
          onClick={() => {
            setPop(null);
            openLibrary("prompts");
          }}
        >
          Browse library…
        </button>
      </Popover>
      <Popover open={pop === "assistant"} onOpenChange={(o) => !o && setPop(null)} anchorRef={btnRef} placement="top-start" width={320} label="Assistant" className="cp-lib-pop">
        <div className="cp-lib-head">Assistant</div>
        <div
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('[role="option"]')) setPop(null);
          }}
        >
          <Slot
            id="assistant-picker"
            props={{ convId: conv.id, compact: true, onPick: () => setPop(null) }}
            fallback={<div className="cp-lib-empty">Assistants bundle a model, instructions and tools.</div>}
          />
        </div>
        <button
          type="button"
          className="cp-lib-foot"
          onClick={() => {
            setPop(null);
            openLibrary("assistants");
          }}
        >
          Browse assistants…
        </button>
      </Popover>
      <Popover open={pop === "connectors"} onOpenChange={(o) => !o && setPop(null)} anchorRef={btnRef} placement="top-start" width={320} label="Connectors" className="cp-lib-pop">
        <div className="cp-lib-head">Connectors for this chat</div>
        {p.servers.length ? (
          <div className="cp-conn-list">
            {p.servers.map((s) => (
              <div key={s.id} className={`cp-conn-row${s.enabled ? "" : " is-disabled"}`}>
                <span className={`cp-conn-dot cp-conn-dot--${s.enabled ? (states[s.id]?.status ?? "off") : "off"}`} aria-hidden="true" />
                <span className="cp-conn-name" title={states[s.id]?.error}>
                  {s.name}
                </span>
                <span className="cp-conn-status">{statusText(s, states[s.id])}</span>
                <Switch size="sm" checked={selected.includes(s.id)} disabled={!s.enabled} ariaLabel={`Use ${s.name}`} onChange={() => toggleConnectorFor(conv.id, s.id)} />
              </div>
            ))}
          </div>
        ) : (
          <div className="cp-lib-empty">No connectors yet. Add MCP servers to give the model tools like GitHub or a database.</div>
        )}
        <button
          type="button"
          className="cp-lib-foot"
          onClick={() => {
            setPop(null);
            openSettings("connectors");
          }}
        >
          Manage connectors…
        </button>
      </Popover>
    </>
  );
});

/** Used until P14 registers the `prompt-picker` slot: search + recent templates. */
function PromptListFallback({ onPick }: { onPick: (id: string) => void }): JSX.Element {
  const prompts = useStore(libraryStore, (s) => s.prompts);
  const [q, setQ] = useState("");
  const list = Object.values(prompts)
    .map((t) => ({ t, s: q ? fuzzyScore(q, `${t.name} ${t.tags.join(" ")}`) : 0 }))
    .filter((x) => x.s !== null)
    .sort((a, b) => (q ? (b.s ?? 0) - (a.s ?? 0) : (b.t.lastUsedAt ?? 0) - (a.t.lastUsedAt ?? 0) || a.t.name.localeCompare(b.t.name)))
    .slice(0, 30);
  return (
    <div className="cp-prompt-fallback">
      <input className="cp-lib-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search prompts…" aria-label="Search prompts" autoFocus />
      {list.length ? (
        <div className="cp-prompt-list" role="listbox" aria-label="Prompts">
          {list.map(({ t }) => (
            <button key={t.id} type="button" role="option" aria-selected={false} className="cp-prompt-item" onClick={() => onPick(t.id)}>
              <span className="cp-prompt-name">{t.name}</span>
              {t.description && <span className="cp-prompt-hint">{t.description}</span>}
            </button>
          ))}
        </div>
      ) : (
        <div className="cp-lib-empty">{q ? "No prompts match." : "Save prompts you reuse in the library."}</div>
      )}
    </div>
  );
}
