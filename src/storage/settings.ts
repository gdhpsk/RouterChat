// Settings v2 in localStorage (§3.3) + v1 → v2 mapping. Must NOT import db.ts or anything that does:
// the quick-ask window imports this module.
import type { Assistant, McpServerConfig, ParamState, ProviderConfig, Settings, VoiceSettings, WorkspaceInfo } from "../core/types";
import { folderName } from "../core/format";

export const SETTINGS_KEY_V2 = "routerchat.settings.v2";
export const SETTINGS_KEY_V1 = "routerchat.settings.v1";

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  sttModel: null,
  ttsModel: null,
  ttsVoice: "alloy",
  ttsSpeed: 1,
  autoSend: false,
  autoSpeak: false,
  continuous: false,
};

export const DEFAULT_SETTINGS: Settings = {
  version: 2,
  startupMode: "last",
  sendOnEnter: true,
  autoTitle: true,
  developerMode: false,
  notifications: { approvals: true, runFinished: true, minRunSeconds: 30, sound: false },
  theme: "system",
  accent: "indigo",
  density: "comfortable",
  fontScale: 1,
  codeFont: "",
  showStats: "hover",
  reduceMotion: "system",
  providers: [{ id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true, headers: { "X-Title": "RouterChat" } }],
  defaultModels: { chat: "openrouter:openai/gpt-4o-mini", workspace: "openrouter:anthropic/claude-sonnet-4.5" },
  favorites: [],
  recentModels: [],
  utilityModel: null,
  enrichFromOpenRouter: true,
  preferDirect: true,
  familyRoutes: {},
  hiddenModels: [],
  defaultSystemPrompt: "",
  defaultParams: { enabled: {}, values: {}, extraBody: "" },
  defaultTools: { web: false },
  defaultAssistantId: null,
  artifactsAutoOpen: true,
  defaultAgentMode: "ask",
  maxAgentSteps: 50,
  agentInstructions: "",
  loadProjectInstructions: true,
  attachMentions: true,
  commandAllow: [],
  hooksEnabled: true,
  workspaces: [],
  mcpServers: [],
  connectorDefaults: { chat: "none", workspace: "all" },
  computer: { hideWindow: true, maxWidth: 1280, keepScreens: 3, settleMs: 600, keepFullScreenshots: 20, explainerSeen: false },
  memoryEnabled: false,
  budget: { dailyUsd: null, monthlyUsd: null, action: "warn" },
  remote: {
    enabled: false,
    bind: [],
    port: 47823,
    requireConfirm: true,
    allowAlways: false,
    allowEscalation: false,
    readOnlyCanStop: true,
    keepAwake: true,
    extraHosts: [],
    behindProxy: false,
    idleExpiryDays: 7,
    maxDevices: 10,
  },
  desktop: { closeToTray: false, quickAskHotkey: null, launchAtLogin: false, checkUpdates: true, updateChannel: "stable" },
  keybindings: {},
  onboardingDone: false,
  dismissedTips: [],
};

/** Deep clone of plain JSON data. */
export function cloneJson<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

export function defaultSettings(): Settings {
  return cloneJson(DEFAULT_SETTINGS);
}

/* ───────────────────────── storage access (guarded: tests and workers have no localStorage) */

function ls(): Storage | null {
  try {
    const s = (globalThis as { localStorage?: Storage }).localStorage;
    return s ?? null;
  } catch {
    return null;
  }
}

function readJson(key: string): unknown {
  const s = ls();
  if (!s) return undefined;
  try {
    const raw = s.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

/* ───────────────────────── model refs */

/** True for "<providerId>:<modelId>" (provider ids are [a-z0-9-]{1,32}, never containing "/"). */
export function isModelRef(s: string): boolean {
  return /^[a-z0-9-]{1,32}:./.test(s);
}

/** Bare v0.3 OpenRouter ids ("openai/gpt-4o", "meta/llama:free") → "openrouter:<id>"; refs pass through. */
export function toModelRef(id: string): string {
  if (!id) return id;
  return isModelRef(id) ? id : `openrouter:${id}`;
}

/* ───────────────────────── normalisation */

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Ensures the ParamState shape (P03's normalizeParamState fills spec defaults where params are read). */
export function normalizeParamShape(p: unknown): ParamState {
  const o = isObj(p) ? p : {};
  return {
    enabled: isObj(o.enabled) ? ({ ...o.enabled } as Record<string, boolean>) : {},
    values: isObj(o.values) ? { ...o.values } : {},
    extraBody: typeof o.extraBody === "string" ? o.extraBody : "",
  };
}

/** Removes the `plugin.web` flag (now `tools.web`); returns whether it was on. Sub-options stay. */
export function stripWebFlag(p: ParamState): { params: ParamState; web: boolean } {
  const web = p.enabled["plugin.web"] === true;
  const enabled = { ...p.enabled };
  const values = { ...p.values };
  delete enabled["plugin.web"];
  delete values["plugin.web"];
  return { params: { ...p, enabled, values }, web };
}

function mergeDefaults<T>(def: T, v: unknown): T {
  if (Array.isArray(def)) return (Array.isArray(v) ? v : cloneJson(def)) as T;
  if (isObj(def)) {
    if (!isObj(v)) return cloneJson(def);
    const out: Record<string, unknown> = { ...v };
    for (const [k, dv] of Object.entries(def)) {
      // maps whose keys are user data (familyRoutes, keybindings, params) keep the stored value as-is
      if (k === "familyRoutes" || k === "keybindings" || k === "defaultParams") out[k] = isObj(v[k]) ? v[k] : cloneJson(dv);
      else out[k] = k in v ? mergeDefaults(dv, v[k]) : cloneJson(dv);
    }
    return out as T;
  }
  if (def === null) return (v === undefined ? null : v) as T;
  return (v === undefined || (typeof v !== typeof def && v !== null) ? def : v) as T;
}

/** Fills missing fields of a stored v2 object with defaults. */
export function normalizeSettings(v: unknown): Settings {
  const s = mergeDefaults(DEFAULT_SETTINGS, v);
  s.version = 2;
  s.defaultParams = normalizeParamShape(s.defaultParams);
  if (!Array.isArray(s.providers) || !s.providers.length) s.providers = cloneJson(DEFAULT_SETTINGS.providers);
  s.fontScale = Math.min(1.25, Math.max(0.875, Number(s.fontScale) || 1));
  if (isObj(v) && isObj(v.voice)) {
    const voice = mergeDefaults(DEFAULT_VOICE_SETTINGS, v.voice);
    voice.sttModel = typeof voice.sttModel === "string" && voice.sttModel.trim() ? voice.sttModel : null;
    voice.ttsModel = typeof voice.ttsModel === "string" && voice.ttsModel.trim() ? voice.ttsModel : null;
    voice.ttsVoice = typeof voice.ttsVoice === "string" && voice.ttsVoice.trim() ? voice.ttsVoice : DEFAULT_VOICE_SETTINGS.ttsVoice;
    const speed = Number(voice.ttsSpeed);
    voice.ttsSpeed = Number.isFinite(speed) ? Math.min(2, Math.max(0.5, speed)) : DEFAULT_VOICE_SETTINGS.ttsSpeed;
    s.voice = voice;
  } else {
    delete s.voice;
  }
  return s;
}

/* ───────────────────────── v1 → v2 */

/** v0.3 settings shape (only what the mapping reads). */
export interface LegacySettingsV1 {
  apiKey?: string;
  theme?: "dark" | "light";
  defaultModel?: string;
  defaultSystemPrompt?: string;
  defaultParams?: Partial<ParamState>;
  presets?: { id?: string; name?: string; model?: string; systemPrompt?: string; params?: Partial<ParamState> }[];
  favorites?: string[];
  referer?: string;
  appTitle?: string;
  extraHeaders?: string;
  sendOnEnter?: boolean;
  fontSize?: number;
  showStats?: boolean;
  autoTitle?: boolean;
  recentFolders?: string[];
  defaultAgentMode?: string;
  maxAgentSteps?: number;
  agentInstructions?: string;
  loadProjectInstructions?: boolean;
  attachMentions?: boolean;
  mcpServers?: (Partial<McpServerConfig> & { autoApprove?: boolean })[];
  computerHideWindow?: boolean;
  computerMaxWidth?: number;
  computerKeepScreens?: number;
  computerSettleMs?: number;
}

function parseHeaderJson(text: string | undefined): Record<string, string> {
  if (!text || !text.trim()) return {};
  try {
    const v: unknown = JSON.parse(text);
    if (!isObj(v)) return {};
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v)) if (val !== undefined && val !== null) out[k] = String(val);
    return out;
  } catch {
    return {};
  }
}

const AGENT_MODES = new Set(["plan", "read-only", "ask", "auto-edit", "full"]);

/** Pure v1 → v2 mapping (§3.3 table). */
export function settingsFromV1(v1: LegacySettingsV1, now = Date.now()): Settings {
  const s = defaultSettings();
  if (v1.theme === "dark" || v1.theme === "light") s.theme = v1.theme;
  if (typeof v1.defaultModel === "string" && v1.defaultModel) {
    const ref = toModelRef(v1.defaultModel);
    s.defaultModels = { chat: ref, workspace: ref };
  }
  if (typeof v1.defaultSystemPrompt === "string") s.defaultSystemPrompt = v1.defaultSystemPrompt;
  const { params, web } = stripWebFlag(normalizeParamShape(v1.defaultParams));
  s.defaultParams = params;
  s.defaultTools = { web };
  if (Array.isArray(v1.favorites)) s.favorites = v1.favorites.filter((x) => typeof x === "string" && x).map(toModelRef);
  const headers: Record<string, string> = {};
  if (v1.referer && v1.referer.trim()) headers["HTTP-Referer"] = v1.referer.trim();
  headers["X-Title"] = v1.appTitle && v1.appTitle.trim() ? v1.appTitle.trim() : "RouterChat";
  Object.assign(headers, parseHeaderJson(v1.extraHeaders));
  const or: ProviderConfig = { id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true, headers };
  s.providers = [or];
  if (typeof v1.sendOnEnter === "boolean") s.sendOnEnter = v1.sendOnEnter;
  if (typeof v1.autoTitle === "boolean") s.autoTitle = v1.autoTitle;
  if (typeof v1.showStats === "boolean") s.showStats = v1.showStats ? "hover" : "never";
  if (typeof v1.fontSize === "number" && Number.isFinite(v1.fontSize)) s.fontScale = Math.min(1.25, Math.max(0.875, v1.fontSize / 15));
  if (Array.isArray(v1.recentFolders)) {
    const seen = new Set<string>();
    const ws: WorkspaceInfo[] = [];
    v1.recentFolders.forEach((path, i) => {
      if (typeof path !== "string" || !path) return;
      const k = path.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      ws.push({ path, name: folderName(path), lastUsedAt: now - i });
    });
    s.workspaces = ws;
  }
  if (typeof v1.defaultAgentMode === "string" && AGENT_MODES.has(v1.defaultAgentMode)) s.defaultAgentMode = v1.defaultAgentMode as Settings["defaultAgentMode"];
  if (typeof v1.maxAgentSteps === "number" && v1.maxAgentSteps > 0) s.maxAgentSteps = v1.maxAgentSteps;
  if (typeof v1.agentInstructions === "string") s.agentInstructions = v1.agentInstructions;
  if (typeof v1.loadProjectInstructions === "boolean") s.loadProjectInstructions = v1.loadProjectInstructions;
  if (typeof v1.attachMentions === "boolean") s.attachMentions = v1.attachMentions;
  if (Array.isArray(v1.mcpServers)) {
    s.mcpServers = v1.mcpServers
      .filter((m) => m && typeof m === "object" && typeof m.name === "string")
      .map((m) => {
        const { autoApprove, ...rest } = m;
        const cfg: McpServerConfig = {
          id: typeof rest.id === "string" && rest.id ? rest.id : `mcp-${(rest.name as string).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          name: rest.name as string,
          enabled: rest.enabled !== false,
          transport: rest.transport === "http" ? "http" : "stdio",
          approval: autoApprove ? "all-free" : "ask",
        };
        if (rest.command !== undefined) cfg.command = rest.command;
        if (rest.args !== undefined) cfg.args = rest.args;
        if (rest.env !== undefined) cfg.env = rest.env;
        if (rest.cwd !== undefined) cfg.cwd = rest.cwd;
        if (rest.url !== undefined) cfg.url = rest.url;
        if (rest.headers !== undefined) cfg.headers = rest.headers;
        if (rest.timeoutSeconds !== undefined) cfg.timeoutSeconds = rest.timeoutSeconds;
        return cfg;
      });
  }
  s.computer = {
    ...s.computer,
    hideWindow: typeof v1.computerHideWindow === "boolean" ? v1.computerHideWindow : s.computer.hideWindow,
    maxWidth: typeof v1.computerMaxWidth === "number" ? v1.computerMaxWidth : s.computer.maxWidth,
    keepScreens: typeof v1.computerKeepScreens === "number" ? v1.computerKeepScreens : s.computer.keepScreens,
    settleMs: typeof v1.computerSettleMs === "number" ? v1.computerSettleMs : s.computer.settleMs,
  };
  s.onboardingDone = typeof v1.apiKey === "string" && v1.apiKey.trim().length > 0;
  s.developerMode = true;
  s.desktop = { ...s.desktop, quickAskHotkey: null };
  return s;
}

/** v1 presets → Assistant rows (emoji 🤖, instructions = systemPrompt, model ref, params; plugin.web → tools.web). */
export function presetsToAssistants(presets: LegacySettingsV1["presets"], now = Date.now()): Assistant[] {
  if (!Array.isArray(presets)) return [];
  const out: Assistant[] = [];
  presets.forEach((p, i) => {
    if (!p || typeof p !== "object") return;
    const { params, web } = stripWebFlag(normalizeParamShape(p.params));
    const a: Assistant = {
      id: typeof p.id === "string" && p.id ? p.id : `preset-${i + 1}`,
      name: typeof p.name === "string" && p.name.trim() ? p.name : `Preset ${i + 1}`,
      emoji: "🤖",
      description: "",
      instructions: typeof p.systemPrompt === "string" ? p.systemPrompt : "",
      params,
      starters: [],
      createdAt: now,
      updatedAt: now,
    };
    if (typeof p.model === "string" && p.model) a.model = toModelRef(p.model);
    if (web) a.tools = { web: true };
    out.push(a);
  });
  return out;
}

/** The untouched v1 object (or undefined). */
export function readLegacySettings(): LegacySettingsV1 | undefined {
  const v = readJson(SETTINGS_KEY_V1);
  return isObj(v) ? (v as LegacySettingsV1) : undefined;
}

/* ───────────────────────── public API */

/** v2 key, or migrated from v1 (written back as v2), or defaults. */
export function loadSettings(): Settings {
  const v2 = readJson(SETTINGS_KEY_V2);
  if (isObj(v2)) return normalizeSettings(v2);
  const v1 = readLegacySettings();
  if (v1) {
    const s = settingsFromV1(v1);
    saveSettings(s);
    return s;
  }
  return defaultSettings();
}

/** Immediate write (the settingsStore subscription debounces 300 ms). */
export function saveSettings(s: Settings): void {
  const st = ls();
  if (!st) return;
  try {
    st.setItem(SETTINGS_KEY_V2, JSON.stringify(s));
  } catch (e) {
    console.error("RouterChat: couldn't save settings", e);
  }
}

/** v0.3 OpenRouter key from the untouched v1 settings backup, or "". */
export function legacyApiKey(): string {
  const v1 = readLegacySettings();
  return v1 && typeof v1.apiKey === "string" ? v1.apiKey : "";
}

/** Blanks apiKey in the v1 backup (after P03 moved it to Credential Manager). */
export function clearLegacyApiKey(): void {
  const st = ls();
  const v1 = readLegacySettings();
  if (!st || !v1 || !v1.apiKey) return;
  try {
    st.setItem(SETTINGS_KEY_V1, JSON.stringify({ ...v1, apiKey: "" }));
  } catch {
    /* ignore */
  }
}
