import { beforeEach, describe, expect, it } from "vitest";
import { installLocalStorage } from "../../state/__tests__/env";
import {
  DEFAULT_SETTINGS,
  SETTINGS_KEY_V1,
  SETTINGS_KEY_V2,
  clearLegacyApiKey,
  legacyApiKey,
  loadSettings,
  normalizeSettings,
  presetsToAssistants,
  saveSettings,
  settingsFromV1,
  toModelRef,
  type LegacySettingsV1,
} from "../settings";

const V1: LegacySettingsV1 = {
  apiKey: "sk-or-v1-abc",
  theme: "light",
  defaultModel: "anthropic/claude-3.5-sonnet",
  defaultSystemPrompt: "Be concise.",
  defaultParams: { enabled: { temperature: true, "plugin.web": true }, values: { temperature: 0.3, "plugin.web": true, "plugin.web.engine": "exa" }, extraBody: "{}" },
  presets: [
    { id: "p1", name: "Coder", model: "openai/gpt-4o", systemPrompt: "You code.", params: { enabled: { "plugin.web": true }, values: {}, extraBody: "" } },
    { id: "p2", name: "Plain", systemPrompt: "Hi", params: { enabled: {}, values: {}, extraBody: "" } },
  ],
  favorites: ["openai/gpt-4o", "meta-llama/llama-3.1-8b-instruct:free"],
  referer: "https://example.com",
  appTitle: "MyApp",
  extraHeaders: '{"X-Extra":"1"}',
  sendOnEnter: false,
  fontSize: 18,
  showStats: false,
  autoTitle: false,
  recentFolders: ["C:\\code\\one", "D:\\two\\"],
  defaultAgentMode: "auto-edit",
  maxAgentSteps: 80,
  agentInstructions: "Use tabs.",
  loadProjectInstructions: false,
  attachMentions: false,
  mcpServers: [
    { id: "m1", name: "fs", enabled: true, transport: "stdio", command: "npx", args: ["x"], env: { TOKEN: "secret" }, autoApprove: true },
    { id: "m2", name: "gh", enabled: false, transport: "http", url: "https://h", headers: { Authorization: "Bearer t" } },
  ],
  computerHideWindow: false,
  computerMaxWidth: 1600,
  computerKeepScreens: 5,
  computerSettleMs: 900,
};

describe("settings v1 → v2 mapping (§3.3 table)", () => {
  const now = 1_000_000;
  const s = settingsFromV1(V1, now);

  it("never stores the API key", () => {
    expect(JSON.stringify(s)).not.toContain("sk-or-v1-abc");
  });
  it("theme", () => expect(s.theme).toBe("light"));
  it("defaultModel → both default models as openrouter refs", () => {
    expect(s.defaultModels).toEqual({ chat: "openrouter:anthropic/claude-3.5-sonnet", workspace: "openrouter:anthropic/claude-3.5-sonnet" });
  });
  it("defaultSystemPrompt and defaultParams; plugin.web → defaultTools.web and removed from params", () => {
    expect(s.defaultSystemPrompt).toBe("Be concise.");
    expect(s.defaultTools.web).toBe(true);
    expect(s.defaultParams.enabled).toEqual({ temperature: true });
    expect(s.defaultParams.values).toEqual({ temperature: 0.3, "plugin.web.engine": "exa" });
    expect(s.defaultParams.extraBody).toBe("{}");
  });
  it("favorites are openrouter-prefixed (ids with ':free' too)", () => {
    expect(s.favorites).toEqual(["openrouter:openai/gpt-4o", "openrouter:meta-llama/llama-3.1-8b-instruct:free"]);
  });
  it("referer, appTitle, extraHeaders → OpenRouter provider headers", () => {
    expect(s.providers).toEqual([{ id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true, headers: { "HTTP-Referer": "https://example.com", "X-Title": "MyApp", "X-Extra": "1" } }]);
  });
  it("sendOnEnter, autoTitle same; showStats bool → hover/never", () => {
    expect(s.sendOnEnter).toBe(false);
    expect(s.autoTitle).toBe(false);
    expect(s.showStats).toBe("never");
    expect(settingsFromV1({ showStats: true }).showStats).toBe("hover");
  });
  it("fontSize → fontScale clamped", () => {
    expect(s.fontScale).toBeCloseTo(1.2);
    expect(settingsFromV1({ fontSize: 30 }).fontScale).toBe(1.25);
    expect(settingsFromV1({ fontSize: 8 }).fontScale).toBe(0.875);
  });
  it("recentFolders → workspaces", () => {
    expect(s.workspaces).toEqual([
      { path: "C:\\code\\one", name: "one", lastUsedAt: now },
      { path: "D:\\two\\", name: "two", lastUsedAt: now - 1 },
    ]);
  });
  it("agent fields carried over", () => {
    expect(s.defaultAgentMode).toBe("auto-edit");
    expect(s.maxAgentSteps).toBe(80);
    expect(s.agentInstructions).toBe("Use tabs.");
    expect(s.loadProjectInstructions).toBe(false);
    expect(s.attachMentions).toBe(false);
  });
  it("mcpServers autoApprove → approval policy", () => {
    expect(s.mcpServers[0]).toMatchObject({ id: "m1", name: "fs", enabled: true, approval: "all-free", env: { TOKEN: "secret" } });
    expect(s.mcpServers[1]).toMatchObject({ id: "m2", enabled: false, approval: "ask", transport: "http" });
    expect("autoApprove" in s.mcpServers[0]).toBe(false);
  });
  it("computer* → computer.{…}", () => {
    expect(s.computer).toEqual({ hideWindow: false, maxWidth: 1600, keepScreens: 5, settleMs: 900, keepFullScreenshots: 20, explainerSeen: false });
  });
  it("onboardingDone from apiKey, developerMode on, quick-ask hotkey off, new fields default", () => {
    expect(s.onboardingDone).toBe(true);
    expect(settingsFromV1({}).onboardingDone).toBe(false);
    expect(s.developerMode).toBe(true);
    expect(s.desktop.quickAskHotkey).toBeNull();
    expect(s.remote).toEqual(DEFAULT_SETTINGS.remote);
    expect(s.version).toBe(2);
    expect(s.startupMode).toBe("last");
  });
  it("presets → assistants", () => {
    const a = presetsToAssistants(V1.presets, now);
    expect(a).toHaveLength(2);
    expect(a[0]).toMatchObject({ id: "p1", name: "Coder", emoji: "🤖", instructions: "You code.", model: "openrouter:openai/gpt-4o", tools: { web: true } });
    expect(a[0].params?.enabled).toEqual({});
    expect(a[1].tools).toBeUndefined();
    expect(a[1].model).toBeUndefined();
  });
  it("toModelRef keeps refs", () => {
    expect(toModelRef("ollama:llama3.2:3b")).toBe("ollama:llama3.2:3b");
    expect(toModelRef("openai/gpt-4o:free")).toBe("openrouter:openai/gpt-4o:free");
  });
});

describe("loadSettings / saveSettings / legacy key", () => {
  beforeEach(() => {
    installLocalStorage();
  });

  it("defaults when nothing is stored", () => {
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("migrates v1 once and leaves the v1 key untouched", () => {
    localStorage.setItem(SETTINGS_KEY_V1, JSON.stringify(V1));
    const s = loadSettings();
    expect(s.defaultModels.chat).toBe("openrouter:anthropic/claude-3.5-sonnet");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY_V2) as string).version).toBe(2);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY_V1) as string).apiKey).toBe("sk-or-v1-abc");
    expect(legacyApiKey()).toBe("sk-or-v1-abc");
    clearLegacyApiKey();
    expect(legacyApiKey()).toBe("");
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY_V1) as string).theme).toBe("light");
  });

  it("v2 round trip fills missing fields", () => {
    saveSettings({ ...DEFAULT_SETTINGS, theme: "dark" });
    const partial = JSON.parse(localStorage.getItem(SETTINGS_KEY_V2) as string);
    delete partial.remote;
    delete partial.computer.keepFullScreenshots;
    localStorage.setItem(SETTINGS_KEY_V2, JSON.stringify(partial));
    const s = loadSettings();
    expect(s.theme).toBe("dark");
    expect(s.remote).toEqual(DEFAULT_SETTINGS.remote);
    expect(s.computer.keepFullScreenshots).toBe(20);
    expect(normalizeSettings({ keybindings: { "chat.new": null } }).keybindings).toEqual({ "chat.new": null });
  });
});
