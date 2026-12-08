// Library actions used by the page, the slots and the commands (no React).
import type { Assistant, Conversation, ConvMode, ParamState } from "../core/types";
import { markPromptUsed } from "../state/library";
import { BUILTIN_ASSISTANTS } from "../state/builtins";
import { newConversation, resolveNewConversation, updateConversation } from "../state/actions";
import { convStore, libraryStore, settingsStore, uiStore } from "../state/stores";
import { closePage } from "../state/ui";
import { runCommand, type CommandContext } from "../ui/registry/commands";
import { toast } from "../ui/registry/toastStore";
import { applySlashArgument } from "./prompts";

/** Deep-link sentinel used with openLibrary("assistants", ARTIFACTS_TAB_ITEM) so LibraryTab stays frozen. */
export const ARTIFACTS_TAB_ITEM = "__artifacts__";

export function getAssistant(id: string | null | undefined): Assistant | undefined {
  if (!id) return undefined;
  return libraryStore.get().assistants[id] ?? BUILTIN_ASSISTANTS.find((a) => a.id === id);
}

/** All assistants for pickers: built-ins first (in their fixed order), then custom ones by name. */
export function listAssistants(map: Record<string, Assistant>): Assistant[] {
  const builtinOrder = new Map(BUILTIN_ASSISTANTS.map((a, i) => [a.id, i]));
  const all = new Map<string, Assistant>();
  for (const a of BUILTIN_ASSISTANTS) all.set(a.id, a);
  for (const a of Object.values(map)) all.set(a.id, a);
  return [...all.values()].sort((a, b) => {
    const ia = builtinOrder.get(a.id);
    const ib = builtinOrder.get(b.id);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return a.name.localeCompare(b.name);
  });
}

const cloneParams = (p: ParamState): ParamState => JSON.parse(JSON.stringify(p)) as ParamState;

function leavePage(): void {
  if (uiStore.get().page.kind !== "app") closePage();
}

/**
 * "New chat with…" (§5 P14): a Chat-mode conversation bound to the assistant. The assistant's model, params,
 * tools and permission default are applied by newConversation's defaults chain; the conversation's own
 * system prompt starts empty (the assistant's instructions are their own system-prompt part).
 */
export function startChatWithAssistant(assistantId: string): Conversation | null {
  const a = getAssistant(assistantId);
  if (!a) {
    toast.show({ text: "That assistant no longer exists", tone: "warn" });
    return null;
  }
  const init: Partial<Conversation> = { mode: "chat", assistantId: a.id, systemPrompt: "" };
  if (a.model) init.model = a.model;
  if (a.params) init.params = cloneParams(a.params);
  const conv = newConversation(init, { activate: true, reuseEmpty: true });
  leavePage();
  return conv;
}

/** "New chat in project" */
export function startChatInProject(projectId: string): Conversation | null {
  if (!libraryStore.get().projects[projectId]) {
    toast.show({ text: "That project no longer exists", tone: "warn" });
    return null;
  }
  const conv = newConversation({ mode: "chat", projectId }, { activate: true, reuseEmpty: true });
  leavePage();
  return conv;
}

/**
 * Sets (or clears, with null) a conversation's assistant. While the conversation is still empty
 * (`messageCount === 0`) the assistant's model, params, tools and permission default are applied too;
 * clearing restores the defaults for whatever the previous assistant had set.
 */
export function applyAssistantToConversation(convId: string, assistantId: string | null): void {
  const c = convStore.get().byId[convId];
  if (!c) return;
  if ((c.assistantId ?? null) === assistantId) return;
  const next = getAssistant(assistantId);
  if (assistantId && !next) return;
  if (c.messageCount > 0) {
    updateConversation(
      convId,
      (cur) => {
        const out: Conversation = { ...cur };
        if (assistantId) out.assistantId = assistantId;
        else delete out.assistantId;
        return out;
      },
      { touch: false },
    );
    return;
  }
  const prev = getAssistant(c.assistantId);
  // defaults for this conversation without any assistant (settings → workspace → project)
  const base = resolveNewConversation({
    mode: c.mode,
    ...(c.workspace ? { workspace: c.workspace } : {}),
    ...(c.projectId ? { projectId: c.projectId } : {}),
    assistantId: "",
  });
  updateConversation(
    convId,
    (cur) => {
      const out: Conversation = { ...cur };
      if (next) {
        out.assistantId = next.id;
        if (next.model) out.model = next.model;
        else if (prev?.model) out.model = base.model;
        if (next.params) out.params = cloneParams(next.params);
        else if (prev?.params) out.params = cloneParams(base.params);
        if (next.agentMode) out.agentMode = next.agentMode;
        else if (prev?.agentMode) out.agentMode = base.agentMode;
        const tools = { ...cur.tools };
        if (next.tools?.web !== undefined) tools.web = next.tools.web;
        else if (prev?.tools?.web !== undefined) tools.web = base.tools.web;
        if (next.tools?.computer !== undefined) tools.computer = next.tools.computer;
        else if (prev?.tools?.computer !== undefined) tools.computer = base.tools.computer;
        if (next.tools?.connectors !== undefined) tools.connectors = Array.isArray(next.tools.connectors) ? [...next.tools.connectors] : next.tools.connectors;
        else if (prev?.tools?.connectors !== undefined) tools.connectors = base.tools.connectors;
        out.tools = tools;
      } else {
        delete out.assistantId;
        if (prev?.model) out.model = base.model;
        if (prev?.params) out.params = cloneParams(base.params);
        if (prev?.agentMode) out.agentMode = base.agentMode;
        if (prev?.tools) out.tools = { ...cur.tools, ...base.tools };
      }
      return out;
    },
    { touch: false },
  );
}

/**
 * Inserts a template into the active conversation's composer (the composer runs the fill form).
 * Leaves the Library page first. Creates a chat when nothing is open.
 */
export async function insertPrompt(promptId: string, arg?: string, ctx?: Partial<CommandContext>): Promise<boolean> {
  const p = libraryStore.get().prompts[promptId];
  if (!p) {
    toast.show({ text: "That prompt no longer exists", tone: "warn" });
    return false;
  }
  leavePage();
  let convId = ctx?.activeConvId ?? uiStore.get().activeId;
  if (!convId || !convStore.get().byId[convId]) {
    const view: ConvMode = uiStore.get().view;
    const mode: ConvMode = view === "workspace" && settingsStore.get().workspaces.length ? "workspace" : "chat";
    convId = newConversation({ mode }, { activate: true, reuseEmpty: true }).id;
  }
  const body = arg ? applySlashArgument(p.body, arg) : p.body;
  markPromptUsed(promptId);
  const ok = await runCommand("composer.insert", body, { ...(ctx ?? {}), activeConvId: convId });
  if (!ok) toast.show({ text: "Couldn't insert the prompt: the composer isn't available", tone: "warn" });
  return ok;
}

/** Projects that conversations belong to, with chat counts (for project cards). */
export function chatCountsByProject(byId: Record<string, Conversation>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of Object.values(byId)) {
    if (c.projectId && !c.incognito) out[c.projectId] = (out[c.projectId] ?? 0) + 1;
  }
  return out;
}
