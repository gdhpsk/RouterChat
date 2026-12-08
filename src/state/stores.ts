// App stores (§3.2, §4.2). Mutations only through src/state/actions.ts, ui.ts and library.ts.
import { createStore, type Store } from "./createStore";
import type {
  Artifact,
  Assistant,
  ChatMessage,
  ConvMode,
  Conversation,
  LibraryTab,
  McpServerState,
  MemoryItem,
  ModelPurpose,
  ModelRef,
  PendingApproval,
  PendingQuestion,
  Project,
  PromptTemplate,
  QueuedInput,
  RunState,
  Settings,
  SettingsSection,
} from "../core/types";
import { loadSettings, saveSettings } from "../storage/settings";

export interface ConvState {
  byId: Record<string, Conversation>;
  loaded: boolean;
}
export interface ConvMessages {
  byId: Record<string, ChatMessage>;
  status: "loading" | "ready" | "error";
  error?: string;
}
export interface MsgState {
  byConv: Record<string, ConvMessages>;
}
export interface RunStoreState {
  runs: Record<string, RunState>;
  approvals: Record<string, PendingApproval>;
  queued: Record<string, QueuedInput[]>;
  questions?: Record<string, PendingQuestion>;
}
export interface McpState {
  states: Record<string, McpServerState>;
}
export interface LibraryState {
  projects: Record<string, Project>;
  assistants: Record<string, Assistant>;
  prompts: Record<string, PromptTemplate>;
  memory: Record<string, MemoryItem>;
  loaded: boolean;
}
export interface ArtifactState {
  byId: Record<string, Artifact>;
}
export type Overlay =
  | { kind: "lightbox"; src: string }
  | { kind: "json"; title: string; data: unknown }
  | { kind: "confirm"; title: string; message: string; confirmLabel: string; danger?: boolean; onConfirm: () => void; requireText?: string }
  | { kind: "computer-explainer"; convId: string }
  | { kind: "shortcuts" }
  | { kind: "approval-review"; callId: string }
  /** convId set → "conversation" purpose applies the pick to that conversation itself; otherwise onPick receives it */
  | { kind: "model-picker"; convId: string | null; purpose: ModelPurpose; current?: ModelRef; onPick?: (ref: ModelRef | null) => void }
  /** rendered by the component registered with registerOverlay(id) (P02 §4.6.7) */
  | { kind: "custom"; id: string; props?: Record<string, unknown> };
export type Page =
  | { kind: "app" }
  | { kind: "settings"; section: SettingsSection; anchor?: string }
  | { kind: "library"; tab: LibraryTab; itemId?: string }
  | { kind: "onboarding"; step: number };
export interface UiState {
  /** sidebar mode switch */
  view: ConvMode;
  activeId: string | null;
  lastActive: Record<ConvMode, string | null>;
  sidebar: { open: boolean; width: number };
  inspector: { open: Record<ConvMode, boolean>; tab: Record<ConvMode, string>; width: number; fullscreen: boolean };
  page: Page;
  palette: { open: boolean; query: string };
  overlay: Overlay | null;
  /** sidebar multi-selection */
  selection: string[];
  /** sidebar tag filter (null = all) */
  tagFilter: string | null;
  /** incremented to request composer focus */
  focusComposer: number;
  /** jump target after search */
  highlight: { convId: string; msgId: string; at: number } | null;
  artifact: { id: string | null; version: number | null };
  /** "What's new" / migration notice (Markdown-free plain text + optional bullet list) */
  notice: { title: string; lines: string[] } | null;
  /** set by P07 when an update is ready; rendered as the sidebar update banner by P09 */
  update: { version: string; notes?: string } | null;
  /** desktop integration status shown by settings/onboarding */
  desktop: { quickAskError: string | null };
  /** navigator.onLine combined with the last cloud network error */
  online: boolean;
}

export const DEFAULT_SIDEBAR_WIDTH = 272;
export const DEFAULT_INSPECTOR_WIDTH = 380;

export function initialUiState(): UiState {
  const nav = (globalThis as { navigator?: Navigator }).navigator;
  return {
    view: "chat",
    activeId: null,
    lastActive: { chat: null, workspace: null },
    sidebar: { open: true, width: DEFAULT_SIDEBAR_WIDTH },
    inspector: { open: { chat: false, workspace: true }, tab: { chat: "tune", workspace: "files" }, width: DEFAULT_INSPECTOR_WIDTH, fullscreen: false },
    page: { kind: "app" },
    palette: { open: false, query: "" },
    overlay: null,
    selection: [],
    tagFilter: null,
    focusComposer: 0,
    highlight: null,
    artifact: { id: null, version: null },
    notice: null,
    update: null,
    desktop: { quickAskError: null },
    online: nav && typeof nav.onLine === "boolean" ? nav.onLine : true,
  };
}

export const settingsStore: Store<Settings> = createStore<Settings>(loadSettings());
export const convStore: Store<ConvState> = createStore<ConvState>({ byId: {}, loaded: false });
export const msgStore: Store<MsgState> = createStore<MsgState>({ byConv: {} });
export const runStore: Store<RunStoreState> = createStore<RunStoreState>({ runs: {}, approvals: {}, queued: {}, questions: {} });
export const uiStore: Store<UiState> = createStore<UiState>(initialUiState());
export const mcpStore: Store<McpState> = createStore<McpState>({ states: {} });
export const libraryStore: Store<LibraryState> = createStore<LibraryState>({ projects: {}, assistants: {}, prompts: {}, memory: {}, loaded: false });
export const artifactStore: Store<ArtifactState> = createStore<ArtifactState>({ byId: {} });
// catalogStore is owned by P03 (src/providers/catalog.ts).

/* ───────────────────────── settings persistence: debounced 300 ms; flushSettingsSave() for urgent paths */

let settingsTimer: ReturnType<typeof setTimeout> | null = null;
let settingsDirty = false;

export function flushSettingsSave(): void {
  if (settingsTimer) clearTimeout(settingsTimer);
  settingsTimer = null;
  if (!settingsDirty) return;
  settingsDirty = false;
  saveSettings(settingsStore.get());
}

settingsStore.subscribe(() => {
  settingsDirty = true;
  if (settingsTimer) clearTimeout(settingsTimer);
  settingsTimer = setTimeout(flushSettingsSave, 300);
});
