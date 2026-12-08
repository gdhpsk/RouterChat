// Engine slash commands (§4.6.2 P08 list), registered with the plain registerCommands(). Every command acts on
// ctx.activeConvId (never on uiStore), so `/compact` from a phone compacts the phone's conversation.
import type { AgentMode } from "../core/types";
import { EngineError } from "../core/engine";
import { fmtCost, uid } from "../core/format";
import { AGENT_MODES, MODE_INFO } from "../core/toolinfo";
import { appendMessage, clearMessages, newConversation, updateConversation } from "../state/actions";
import { upsertMemory } from "../state/library";
import { findSlash, parseSlash, registerCommands, runCommand, type CommandContext, type CommandDef } from "../ui/registry/commands";
import { toast } from "../ui/registry/toastStore";
import { getConv, settings, type Runtime } from "./runtime";

export const INIT_PROMPT =
  "Explore this project (structure, languages, build/test commands, conventions) and write a concise AGENTS.md at the workspace root that would help an AI coding agent work here effectively: overview, layout, how to build/run/test, code style, gotchas. If AGENTS.md exists, improve it instead.";
export const reviewPrompt = (focus: string) =>
  `Review the uncommitted changes in this repository (use \`git status\` and \`git diff\`). Point out bugs, risky changes and missing tests, most important first, with file:line references. Don't modify files.${focus ? ` Focus: ${focus}` : ""}`;
export const summarizePrompt = (focus: string) =>
  `Look through this folder and summarize what it contains${focus ? `, focusing on ${focus}` : ""}. Read key documents (including PDFs, Word and spreadsheets) as needed.`;

function convOf(ctx: CommandContext): string {
  if (!ctx.activeConvId || !getConv(ctx.activeConvId)) throw new EngineError("not_found", "Open a conversation first.");
  return ctx.activeConvId;
}

function workspaceConv(ctx: CommandContext): string {
  const id = convOf(ctx);
  const c = getConv(id);
  if (!c?.workspace || c.mode !== "workspace") throw new EngineError("invalid", "This command works in Workspace mode: open a folder first.");
  return id;
}

function say(rt: Runtime, ctx: CommandContext, convId: string | undefined, text: string, tone: "neutral" | "ok" | "warn" = "neutral"): void {
  if (ctx.source === "desktop") toast.show({ text, tone });
  rt.emit({ type: "notice", ...(convId ? { convId } : {}), level: tone === "warn" ? "warn" : "info", text });
}

export function setAgentMode(rt: Runtime, convId: string, mode: AgentMode, source: "desktop" | "remote"): void {
  if (!AGENT_MODES.includes(mode)) throw new EngineError("invalid", `Modes: ${AGENT_MODES.join(", ")}`);
  if (source === "remote" && mode === "full" && !settings().remote.allowEscalation) throw new EngineError("invalid", "Full access can't be turned on from a remote device.");
  const c = getConv(convId);
  if (!c) throw new EngineError("not_found", "Conversation not found");
  if ((c.agentMode ?? settings().defaultAgentMode) === mode) return;
  updateConversation(convId, (x) => ({ ...x, agentMode: mode }), { touch: false });
  if (!rt.runs.has(convId) && c.messageCount > 0) appendMessage(convId, { id: uid(), role: "system", notice: true, content: `Permission mode: ${MODE_INFO[mode].label}`, createdAt: rt.now() });
}

export function engineSlashCommands(rt: Runtime): CommandDef[] {
  const agentPrompt = async (ctx: CommandContext, text: string) => {
    const id = workspaceConv(ctx);
    await rt.api.send(id, { text });
  };
  return [
    {
      id: "chat.compact",
      title: "Compact conversation",
      section: "Conversation",
      keywords: ["summarize", "context", "shorten"],
      run: (ctx, arg) => rt.api.compact(convOf(ctx), arg),
      slash: { name: "compact", hint: "Summarize the chat to free up context", args: "[focus]", remoteSafe: true },
    },
    {
      id: "chat.clear",
      title: "Clear conversation",
      section: "Conversation",
      keywords: ["reset", "empty"],
      run: (ctx) => {
        const id = convOf(ctx);
        if (rt.runs.has(id)) throw new EngineError("busy", "Stop the current reply first.");
        const c = getConv(id);
        const todos = c?.todos;
        const u = clearMessages(id);
        updateConversation(id, (x) => ({ ...x, todos: undefined }), { touch: false });
        if (ctx.source === "desktop")
          toast.show({
            text: "Conversation cleared",
            durationMs: 10_000,
            action: {
              label: "Undo",
              run: () => {
                u.undo();
                if (todos) updateConversation(id, (x) => ({ ...x, todos }), { touch: false });
              },
            },
          });
      },
      slash: { name: "clear", hint: "Clear this chat's messages", remoteSafe: true },
    },
    {
      id: "chat.newHere",
      title: "New conversation here",
      section: "Conversation",
      run: (ctx) => {
        const c = getConv(convOf(ctx));
        if (!c) return;
        const init = c.mode === "workspace" && c.workspace ? { mode: c.mode, workspace: c.workspace } : { mode: c.mode, ...(c.projectId ? { projectId: c.projectId } : {}) };
        newConversation(init, { activate: ctx.source === "desktop", reuseEmpty: ctx.source === "desktop" });
      },
      slash: { name: "new", hint: "New chat (a new session in the same folder in Workspace mode)", remoteSafe: true },
    },
    {
      id: "workspace.init",
      title: "Write AGENTS.md for this folder",
      section: "Workspace",
      run: (ctx) => agentPrompt(ctx, INIT_PROMPT),
      slash: { name: "init", hint: "Have the agent write an AGENTS.md for this folder", remoteSafe: true, modes: ["workspace"] },
    },
    {
      id: "workspace.review",
      title: "Review uncommitted changes",
      section: "Workspace",
      keywords: ["git", "diff", "code review"],
      run: (ctx, arg) => agentPrompt(ctx, reviewPrompt(arg?.trim() ?? "")),
      slash: { name: "review", hint: "Review uncommitted git changes", args: "[focus]", remoteSafe: true, modes: ["workspace"] },
    },
    {
      id: "workspace.summarize",
      title: "Summarize this folder",
      section: "Workspace",
      run: (ctx, arg) => agentPrompt(ctx, summarizePrompt(arg?.trim() ?? "")),
      slash: { name: "summarize", hint: "Summarize what's in this folder", args: "[focus]", remoteSafe: true, modes: ["workspace"] },
    },
    {
      id: "agent.mode",
      title: "Set permission mode",
      section: "Workspace",
      hidden: true,
      run: (ctx, arg) => {
        const id = convOf(ctx);
        const mode = (arg ?? "").trim().toLowerCase() as AgentMode;
        if (!mode) {
          say(rt, ctx, id, `Modes: ${AGENT_MODES.join(", ")}`);
          return;
        }
        setAgentMode(rt, id, mode, ctx.source);
        say(rt, ctx, id, `Permission mode: ${MODE_INFO[mode].label}`);
      },
      slash: { name: "mode", hint: "Set permissions: plan | read-only | ask | auto-edit | full", args: "<plan|read-only|ask|auto-edit|full>", remoteSafe: true },
    },
    {
      id: "agent.plan",
      title: "Plan mode",
      section: "Workspace",
      keywords: ["planning", "propose"],
      run: (ctx) => {
        const id = convOf(ctx);
        setAgentMode(rt, id, "plan", ctx.source);
        say(rt, ctx, id, "Plan mode: the agent researches, then proposes a plan for your approval.");
      },
      slash: { name: "plan", hint: "Switch to Plan mode (research, then propose a plan)", remoteSafe: true },
    },
    {
      id: "chat.cost",
      title: "Conversation cost",
      section: "Conversation",
      keywords: ["tokens", "spend", "usage"],
      run: (ctx) => {
        const id = convOf(ctx);
        const c = getConv(id);
        if (!c) return;
        say(rt, ctx, id, `This chat: ${c.totalTokens.toLocaleString()} tokens, ${fmtCost(c.totalCost) || "$0"}`);
      },
      slash: { name: "cost", hint: "Tokens and cost of this chat", remoteSafe: true },
    },
    {
      id: "memory.remember",
      title: "Remember a fact",
      section: "Library",
      hidden: true,
      run: (ctx, arg) => {
        const text = (arg ?? "").trim();
        if (!text) throw new EngineError("invalid", "Usage: /remember <fact>");
        const c = ctx.activeConvId ? getConv(ctx.activeConvId) : undefined;
        if (c?.incognito) throw new EngineError("invalid", "Memory is off in incognito chats.");
        const now = rt.now();
        upsertMemory({ id: uid(), text: text.slice(0, 1000), scope: c?.projectId ? { projectId: c.projectId } : "global", source: "user", ...(c ? { convId: c.id } : {}), createdAt: now, updatedAt: now });
        say(rt, ctx, c?.id, settings().memoryEnabled ? "Remembered." : "Remembered. Turn on memory in Settings to use it in chats.", "ok");
      },
      slash: { name: "remember", hint: "Save a fact to memory", args: "<fact>" },
    },
  ];
}

export function registerEngineSlash(rt: Runtime): () => void {
  return registerCommands(engineSlashCommands(rt));
}

/** parseSlash + findSlash + runCommand(id, arg, { activeConvId: convId, source }). false = not a known command, or refused. */
export async function runSlash(convId: string, text: string, source: "desktop" | "remote" = "desktop"): Promise<boolean> {
  const parsed = parseSlash(text);
  if (!parsed) return false;
  const def = findSlash(parsed.name);
  if (!def) return false;
  if (source === "remote" && !def.slash?.remoteSafe) return false;
  return runCommand(def.id, parsed.arg, { activeConvId: convId, source });
}
