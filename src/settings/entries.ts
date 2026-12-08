// Static metadata of the P12 settings sections: ids, titles, icons, order and search entries (§2.13, §4.6.4).
// Kept separate from the section components so registration stays tiny (the components are lazy chunks).
import type { SettingsSection } from "../core/types";
import type { IconName } from "../ui/icons";
import type { SettingsEntry } from "../ui/registry/settingsSections";

export interface SectionMeta {
  id: Exclude<SettingsSection, "remote">;
  title: string;
  icon: IconName;
  order: number;
  description: string;
  entries: SettingsEntry[];
}

const e = (anchor: string, label: string, description?: string, keywords?: string[]): SettingsEntry => ({ anchor, label, description, keywords });

export const SECTION_META: SectionMeta[] = [
  {
    id: "general",
    title: "General",
    icon: "settings",
    order: 10,
    description: "Startup, sending, titles, notifications and the quick-ask hotkey.",
    entries: [
      e("general-startup", "Startup mode", "What RouterChat opens with: Chat, Workspace or the last used view", ["chat", "workspace", "last used", "open", "start"]),
      e("general-send", "Send with Enter", "Enter sends and Shift+Enter adds a line; off: Ctrl+Enter sends", ["enter", "ctrl+enter", "newline", "submit"]),
      e("general-autotitle", "Auto-title chats", "Name new chats from their first message", ["title", "rename", "name"]),
      e("general-utility", "Utility model for titles & compaction", "Small model used for titles, summaries and commit messages", ["title model", "compaction", "compact", "summary", "utility"]),
      e("general-notify-approvals", "Notify when approval is needed", "Windows notification while RouterChat is in the background", ["notifications", "toast", "approval", "alert"]),
      e("general-notify-finished", "Notify when a long run finishes", "Only for runs longer than the threshold", ["notifications", "done", "finished"]),
      e("general-notify-sound", "Notification sound", undefined, ["sound", "audio", "notifications"]),
      e("general-tray", "Close to tray", "The close button hides RouterChat; quit from the tray", ["tray", "minimize", "background", "close"]),
      e("general-autostart", "Launch at login", "Start RouterChat when you sign in to Windows", ["autostart", "startup", "boot", "login"]),
      e("general-quickask", "Quick-ask hotkey", "Global shortcut that opens a small ask window from anywhere", ["hotkey", "global shortcut", "quick ask", "ctrl+alt+space", "shortcut"]),
      e("general-dev", "Developer mode", "Role insert, prefill and generate-from-history in the composer menu", ["developer", "role", "prefill", "generate from history", "advanced"]),
    ],
  },
  {
    id: "appearance",
    title: "Appearance",
    icon: "sun",
    order: 20,
    description: "Theme, accent colour, density and text size.",
    entries: [
      e("appearance-theme", "Theme", "System, light or dark", ["dark mode", "light mode", "system", "dark", "light"]),
      e("appearance-accent", "Accent colour", undefined, ["color", "colour", "accent"]),
      e("appearance-density", "Density", "Comfortable or compact spacing", ["compact", "comfortable", "spacing"]),
      e("appearance-font", "Font size", "Scales all text in the app", ["zoom", "text size", "scale", "bigger", "smaller"]),
      e("appearance-codefont", "Code font", "Font used for code blocks and paths", ["monospace", "mono", "font"]),
      e("appearance-stats", "Message stats", "Tokens, cost and speed under replies", ["tokens", "cost", "speed", "statistics"]),
      e("appearance-motion", "Reduce motion", undefined, ["animation", "motion", "accessibility"]),
      e("appearance-artifacts", "Open Artifacts automatically", "Show the Artifacts pane on a turn's first artifact", ["artifacts", "preview", "html"]),
    ],
  },
  {
    id: "providers",
    title: "Providers",
    icon: "cloud",
    order: 30,
    description: "Connect model providers. OpenRouter gives access to 300+ models with one key.",
    entries: [
      e("providers-list", "Provider API keys", "Keys, balances and model lists", ["api key", "key", "openrouter", "openai", "anthropic", "google", "gemini", "groq", "deepseek", "mistral", "xai", "together", "fireworks", "cerebras", "credits"]),
      e("providers-add", "Add provider", "OpenAI- or Anthropic-compatible endpoints and second instances", ["custom", "openai-compatible", "anthropic-compatible", "endpoint", "vllm", "litellm", "llama.cpp", "base url"]),
      e("providers-local", "Local servers", "Ollama and LM Studio running on this PC", ["ollama", "lm studio", "local", "offline"]),
      e("providers-headers", "Request headers", "OpenRouter attribution (X-Title, HTTP-Referer) and extra headers", ["x-title", "referer", "headers", "attribution"]),
    ],
  },
  {
    id: "models",
    title: "Models",
    icon: "sparkles",
    order: 40,
    description: "Default models, favorites and which models are hidden.",
    entries: [
      e("models-default-chat", "Default model for Chat", undefined, ["default model", "chat"]),
      e("models-default-workspace", "Default model for Workspace", undefined, ["default model", "agent", "workspace"]),
      e("models-favorites", "Favorite models", "Shown first in the model menu", ["favorites", "star", "reorder", "pinned models"]),
      e("models-hidden", "Hidden models", undefined, ["hide", "hidden", "unhide"]),
      e("models-prefer-direct", "Prefer direct provider", "Use a provider's own API over OpenRouter when both have the model", ["routing", "direct", "openrouter", "route"]),
      e("models-enrich", "Enrich metadata from OpenRouter", "Fill in prices and capabilities for direct providers", ["catalog", "capabilities", "pricing", "metadata"]),
    ],
  },
  {
    id: "chat-defaults",
    title: "Chat defaults",
    icon: "message",
    order: 50,
    description: "What new chats start with.",
    entries: [
      e("chatdefaults-instructions", "Default instructions", "System prompt for new chats", ["system prompt", "instructions", "prompt"]),
      e("chatdefaults-web", "Web search in new chats", undefined, ["web", "search", "browse", "internet"]),
      e("chatdefaults-tune", "Default parameters", "Temperature, max tokens, reasoning and more", ["temperature", "top p", "top_p", "max tokens", "reasoning", "tune", "params", "parameters", "seed"]),
      e("chatdefaults-assistant", "Default assistant", undefined, ["assistant", "preset", "persona"]),
    ],
  },
  {
    id: "agent",
    title: "Agent",
    icon: "bot",
    order: 90,
    description: "How agents work in Workspace mode.",
    entries: [
      e("agent-mode", "Default permission mode", "Plan, Read only, Ask first, Auto-edit or Full access", ["plan", "read only", "ask", "auto-edit", "full access", "permission", "approval"]),
      e("agent-steps", "Max steps per turn", undefined, ["steps", "limit", "iterations"]),
      e("agent-shell", "Default shell", "Shell used for agent commands and new terminal tabs", ["shell", "powershell", "pwsh", "git bash", "cmd", "wsl", "terminal"]),
      e("agent-hooks", "Lifecycle hooks", "Run .routerchat/hooks.json hooks on PreToolUse, PostToolUse, and TurnEnd", ["hooks", "hooks.json", "pretooluse", "posttooluse", "turnend", "lifecycle"]),
      e("agent-agentsmd", "Load AGENTS.md / CLAUDE.md", "Project instruction files in the folder", ["agents.md", "claude.md", "cursorrules", "project instructions"]),
      e("agent-mentions", "Attach @mentioned files", undefined, ["mention", "@", "attach"]),
      e("agent-instructions", "Global agent instructions", "Added to every agent's system prompt", ["instructions", "system prompt", "agent prompt"]),
      e("agent-allow", "Auto-approved commands", "Command prefixes that run without asking in Ask first", ["allow list", "allowlist", "command prefixes", "npm test", "commands"]),
      e("agent-screens", "Full-res screenshots kept per chat", "Older computer-use screenshots are replaced by thumbnails", ["screenshots", "retention", "storage"]),
      e("agent-folders", "Workspace folders", "Folders you have opened", ["recent folders", "folders", "workspaces"]),
    ],
  },
  {
    id: "connectors",
    title: "Connectors",
    icon: "plug",
    order: 100,
    description: "Give models extra tools with MCP servers.",
    entries: [
      e("connectors-list", "MCP servers", "Status, tools, logs and approval policy", ["mcp", "connectors", "tools", "servers", "model context protocol"]),
      e("connectors-add", "Add connector", "Add by hand or paste JSON from Claude Desktop, Cursor or VS Code", ["add", "paste json", "claude desktop", "cursor", "mcpServers"]),
      e("connectors-defaults", "Connector defaults", "Which connectors new chats and workspaces start with", ["default", "new chats", "mcp"]),
    ],
  },
  {
    id: "computer",
    title: "Computer use",
    icon: "monitor",
    order: 110,
    description: "Let a model see the screen and use the mouse and keyboard.",
    entries: [
      e("computer-hide", "Minimize while working", undefined, ["hide", "minimize", "window"]),
      e("computer-width", "Max screenshot width", undefined, ["screenshot", "resolution", "size"]),
      e("computer-keep", "Screenshots sent per request", undefined, ["screenshots", "context", "images"]),
      e("computer-settle", "Settle delay", "Wait after each action before the next screenshot", ["delay", "wait", "settle"]),
      e("computer-failsafe", "Emergency stop", "Esc in RouterChat or mouse in the top-left corner", ["failsafe", "stop", "corner", "abort"]),
      e("computer-explainer", "Show explainer again", undefined, ["explainer", "intro", "help"]),
    ],
  },
  {
    id: "keyboard",
    title: "Keyboard",
    icon: "keyboard",
    order: 130,
    description: "Every command and its shortcut.",
    entries: [
      e("keyboard-shortcuts", "Keyboard shortcuts", "Click a shortcut to record a new one", ["hotkey", "keybinding", "keybindings", "rebind", "shortcut", "keys"]),
      e("keyboard-conflicts", "Shortcut conflicts", undefined, ["conflict", "duplicate"]),
      e("keyboard-reset", "Reset all shortcuts", undefined, ["reset", "defaults"]),
    ],
  },
  {
    id: "usage",
    title: "Usage",
    icon: "chart",
    order: 140,
    description: "What you spent, where, and your budget.",
    entries: [
      e("usage-summary", "Spend", "Today, last 7 days and last 30 days", ["cost", "spend", "today", "money", "dollars"]),
      e("usage-chart", "Daily spend chart", undefined, ["chart", "graph", "daily"]),
      e("usage-breakdown", "Usage by model, provider and project", undefined, ["breakdown", "models", "providers", "projects", "tokens"]),
      e("usage-chats", "Most expensive chats", undefined, ["expensive", "chats", "cost"]),
      e("usage-csv", "Export usage as CSV", undefined, ["csv", "export", "spreadsheet", "excel"]),
      e("usage-budget", "Budget", "Daily and monthly limits with warn or block", ["limit", "daily", "monthly", "warn", "block", "cap"]),
      e("usage-balances", "Provider balances", undefined, ["credits", "balance", "account"]),
    ],
  },
  {
    id: "data",
    title: "Data & storage",
    icon: "database",
    order: 150,
    description: "Storage, backups, import and export.",
    entries: [
      e("data-storage", "Storage used", "And whether Windows may clear it under disk pressure", ["disk", "size", "persist", "protection", "space"]),
      e("data-export", "Export all chats", "Full backup or the v0.3 format", ["backup", "json", "export", "save"]),
      e("data-import", "Import chats", "v0.3, v1 and v2 JSON backups", ["import", "restore", "v0.3", "backup"]),
      e("data-debug", "Clear debug data", "Stored raw requests and responses", ["raw request", "debug", "logs"]),
      e("data-search", "Rebuild search index", undefined, ["search", "index", "reindex"]),
      e("data-delete", "Delete all chats", undefined, ["clear", "wipe", "remove", "delete"]),
      e("data-folder", "Open data folder", "And the backups folder", ["backups", "folder", "appdata", "explorer"]),
    ],
  },
  {
    id: "about",
    title: "About",
    icon: "info",
    order: 160,
    description: "Version, updates and licenses.",
    entries: [
      e("about-version", "Version", undefined, ["version", "build", "webview"]),
      e("about-updates", "Check for updates", undefined, ["update", "upgrade", "release", "restart"]),
      e("about-channel", "Update channel", undefined, ["beta", "stable", "channel"]),
      e("about-licenses", "Licenses", undefined, ["open source", "third party", "license"]),
      e("about-logs", "Open logs folder", undefined, ["logs", "log", "folder"]),
      e("about-setup", "Run setup again", "Show the first-run setup", ["onboarding", "welcome", "setup", "first run"]),
    ],
  },
];

export const SECTION_TITLES: Record<SettingsSection, string> = {
  ...(Object.fromEntries(SECTION_META.map((m) => [m.id, m.title])) as Record<Exclude<SettingsSection, "remote">, string>),
  remote: "Remote control",
};

export function sectionMeta(id: SettingsSection): SectionMeta | undefined {
  return SECTION_META.find((m) => m.id === id);
}
