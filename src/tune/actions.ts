// Side-effecting helpers of the Tune and Info panes: request preview, edit-link navigation, saving as assistant/default.
// Kept free of JSX so the entry-reachable registration (src/tune/index.ts) can import previewNextRequest cheaply.
import { engine, hasEngine } from "../core/engine";
import { uid } from "../core/format";
import { errorText, isTauri } from "../core/tauri";
import type { Assistant, ParamState } from "../core/types";
import { updateSettings } from "../state/actions";
import { upsertAssistant } from "../state/library";
import { convStore } from "../state/stores";
import { openLibrary, openOverlay, openSettings } from "../state/ui";
import { toast } from "../ui/registry/toast";
import { DIALECT_LABEL } from "./basic";

/** Tune ▸ Raw ▸ Preview next request and the `tune.previewRequest` command: engine().previewRequest → json overlay. */
export async function previewNextRequest(convId: string | null | undefined): Promise<void> {
  if (!convId) {
    toast.show({ text: "Open a conversation first", tone: "warn" });
    return;
  }
  if (!hasEngine()) {
    toast.show({ text: "RouterChat is still starting. Try again in a moment.", tone: "warn" });
    return;
  }
  try {
    const p = await engine().previewRequest(convId);
    const dialect = DIALECT_LABEL[p.dialect as keyof typeof DIALECT_LABEL] ?? p.dialect;
    openOverlay({
      kind: "json",
      title: `Next request · ${p.providerId} · ${dialect}`,
      data: p.dropped.length ? { url: p.url, headers: p.headers, body: p.body, notSent: p.dropped } : { url: p.url, headers: p.headers, body: p.body },
    });
  } catch (e) {
    toast.show({ text: `Couldn't build the request: ${errorText(e)}`, tone: "danger" });
  }
}

/** Opens a file (AGENTS.md / CLAUDE.md) with the system's default app. */
export async function openFileExternally(path: string): Promise<void> {
  if (!isTauri()) {
    toast.show({ text: `Open ${path} in your editor`, tone: "warn" });
    return;
  }
  try {
    const { openPath } = await import("@tauri-apps/plugin-opener");
    await openPath(path);
  } catch (e) {
    toast.show({ text: `Couldn't open the file: ${errorText(e)}`, tone: "danger" });
  }
}

export function openSettingsAt(section: "agent" | "chat-defaults", anchor?: string): void {
  openSettings(section, anchor);
}

export function openAssistant(id: string): void {
  openLibrary("assistants", id);
}

export function openMemory(): void {
  openLibrary("memory");
}

/** ⋯ Save as assistant…: model, instructions, Tune values and web search of the conversation. Returns the new id. */
export function saveConversationAsAssistant(convId: string, name: string): string | null {
  const c = convStore.get().byId[convId];
  if (!c) return null;
  const t = Date.now();
  const a: Assistant = {
    id: uid(),
    name: name.trim() || "My assistant",
    emoji: "✨",
    description: "",
    model: c.model,
    instructions: c.systemPrompt,
    params: JSON.parse(JSON.stringify(c.params)) as ParamState,
    tools: { web: c.tools.web },
    starters: [],
    createdAt: t,
    updatedAt: t,
  };
  if (c.mode === "workspace" && c.agentMode) a.agentMode = c.agentMode;
  upsertAssistant(a);
  toast.show({ text: `Saved assistant “${a.name}”`, tone: "ok", action: { label: "Edit", run: () => openLibrary("assistants", a.id) } });
  return a.id;
}

/** ⋯ Save as default for new chats: Tune values and instructions become the chat defaults. */
export function saveAsDefaults(params: ParamState, systemPrompt: string | undefined): void {
  const clone = JSON.parse(JSON.stringify(params)) as ParamState;
  updateSettings(systemPrompt === undefined ? { defaultParams: clone } : { defaultParams: clone, defaultSystemPrompt: systemPrompt });
  toast.show({ text: "Saved as default for new chats", tone: "ok", action: { label: "Open Settings", run: () => openSettings("chat-defaults") } });
}
