// System prompt assembly (§3.4 "System prompt order"). Each part only if present:
// agent core (workspace) or tools prompt (chat with tools) → AGENTS.md/CLAUDE.md → workspace instructions → computer-use
// prompt → MCP server instructions → project instructions → project knowledge → memory facts → assistant instructions →
// <user_system_prompt> (conversation systemPrompt) → plan-mode instruction.
import type { Assistant, ChatMessage, Conversation } from "../core/types";
import type { ContextPart } from "../core/engine";
import { BUILTIN_ASSISTANTS } from "../state/library";
import { libraryStore, mcpStore } from "../state/stores";
import { estimateTokens, retrieveKnowledge } from "../search/index";
import { PLAN_MODE_PROMPT, agentSystemPrompt, toolsSystemPrompt } from "./tools/local";
import { mcpPrompt } from "./tools/mcp";
import { computerPrompt } from "./tools/computer";
import { memoryPrompt } from "./tools/memory";
import type { ToolSet } from "./toolset";
import { joinPath, settings, type EnvInfo, type Runtime } from "./runtime";

export interface SystemPart {
  source: ContextPart["source"];
  label: string;
  text: string;
  editTarget: ContextPart["editTarget"];
}

const INSTRUCTIONS_TTL_MS = 15_000;
const DEFAULT_CONTEXT = 32_000;

export async function envInfo(rt: Runtime): Promise<EnvInfo | null> {
  if (rt.env.loaded) return rt.env.value;
  try {
    rt.env.value = await rt.call<EnvInfo>("env_info");
  } catch {
    rt.env.value = null;
  }
  rt.env.loaded = true;
  return rt.env.value;
}

/** AGENTS.md / CLAUDE.md & co for a workspace (cached briefly; invalidated when the agent changes files there). */
export async function projectInstructions(rt: Runtime, root: string): Promise<string | null> {
  const key = root.toLowerCase();
  const hit = rt.instructions.get(key);
  if (hit && rt.now() - hit.at < INSTRUCTIONS_TTL_MS) return hit.text;
  let text: string | null = null;
  try {
    const v = await rt.call<string | null>("project_instructions", { root });
    text = typeof v === "string" && v.trim() ? v : null;
  } catch {
    text = null;
  }
  rt.instructions.set(key, { text, at: rt.now() });
  return text;
}

export function invalidateInstructions(rt: Runtime, root: string): void {
  rt.instructions.delete(root.toLowerCase());
}

export function assistantOf(conv: Conversation): Assistant | undefined {
  if (!conv.assistantId) return undefined;
  return libraryStore.get().assistants[conv.assistantId] ?? BUILTIN_ASSISTANTS.find((a) => a.id === conv.assistantId);
}

function lastUserText(path: ChatMessage[]): string {
  for (let i = path.length - 1; i >= 0; i--) if (path[i].role === "user" && !path[i].notice) return path[i].content;
  return "";
}

/** System prompt parts in send order. */
export async function systemParts(rt: Runtime, conv: Conversation, ts: ToolSet, path: ChatMessage[], contextLength: number | undefined): Promise<SystemPart[]> {
  const s = settings();
  const parts: SystemPart[] = [];
  const date = new Date(rt.now()).toDateString();
  const workspace = conv.mode === "workspace" ? conv.workspace : undefined;

  if (ts.harness) {
    const env = await envInfo(rt);
    if (workspace) parts.push({ source: "agent", label: "Agent instructions", text: agentSystemPrompt({ workspace, env, mode: ts.mode, todos: conv.todos, date, shell: s.shell }), editTarget: null });
    else parts.push({ source: "tools", label: "Tools instructions", text: toolsSystemPrompt(env, ts.mode, date), editTarget: null });
    if (s.agentInstructions?.trim()) parts.push({ source: "global", label: "Your agent instructions", text: s.agentInstructions.trim(), editTarget: { kind: "settings", section: "agent", anchor: "agentInstructions" } });
  }

  if (workspace && ts.harness && s.loadProjectInstructions) {
    const text = await projectInstructions(rt, workspace);
    if (text) {
      const file = /^# From (.+)$/m.exec(text)?.[1]?.trim() ?? "AGENTS.md";
      parts.push({ source: "agents-md", label: file, text: `<project_instructions>\n${text}\n</project_instructions>`, editTarget: { kind: "file", path: joinPath(workspace, file) } });
    }
  }

  if (workspace) {
    const ws = s.workspaces.find((w) => w.path.toLowerCase() === workspace.toLowerCase());
    if (ws?.instructions?.trim()) parts.push({ source: "workspace", label: "Folder instructions", text: `<workspace_instructions>\n${ws.instructions.trim()}\n</workspace_instructions>`, editTarget: { kind: "workspace", path: ws.path } });
  }

  if (ts.computer) parts.push({ source: "computer", label: "Computer use", text: computerPrompt(ts.computer, { hideWindow: s.computer.hideWindow }), editTarget: null });

  if (ts.mcpRefs.length) parts.push({ source: "mcp", label: "Connectors", text: mcpPrompt(ts.mcpRefs, mcpStore.get().states), editTarget: null });

  const project = conv.projectId ? libraryStore.get().projects[conv.projectId] : undefined;
  if (project) {
    if (project.instructions?.trim())
      parts.push({ source: "project", label: `Project: ${project.name}`, text: `<project name="${project.name}">\n${project.instructions.trim()}\n</project>`, editTarget: { kind: "project", projectId: project.id } });
    if (project.knowledge?.length) {
      const ctx = contextLength ?? DEFAULT_CONTEXT;
      const query = lastUserText(path);
      try {
        let r = await retrieveKnowledge(project.id, query, Math.floor(ctx * 0.3));
        if (!r.whole) r = await retrieveKnowledge(project.id, query, Math.floor(ctx * 0.15));
        if (r.chunks.length) {
          const names = new Map(project.knowledge.map((f) => [f.id, f.name]));
          const byFile = new Map<string, string[]>();
          for (const c of r.chunks) {
            const list = byFile.get(c.fileId) ?? [];
            list.push(c.heading && !r.whole ? `## ${c.heading}\n${c.text}` : c.text);
            byFile.set(c.fileId, list);
          }
          const body = [...byFile].map(([fid, texts]) => `<knowledge file="${names.get(fid) ?? fid}">\n${texts.join("\n\n")}\n</knowledge>`).join("\n");
          const intro = r.whole ? "Project knowledge files:" : "Excerpts from the project knowledge files most relevant to the latest message:";
          parts.push({ source: "knowledge", label: r.whole ? "Knowledge (whole files)" : "Knowledge (excerpts)", text: `${intro}\n${body}`, editTarget: { kind: "project", projectId: project.id } });
        }
      } catch {
        /* knowledge unavailable: continue without it */
      }
    }
  }

  if (s.memoryEnabled && !conv.incognito) {
    const text = memoryPrompt(conv, ts.local.has("memory_update"));
    if (text) parts.push({ source: "memory", label: "Memory", text, editTarget: { kind: "library", tab: "memory" } });
  }

  const assistant = assistantOf(conv);
  if (assistant?.instructions?.trim()) parts.push({ source: "assistant", label: `${assistant.emoji} ${assistant.name}`.trim(), text: assistant.instructions.trim(), editTarget: { kind: "assistant", assistantId: assistant.id } });

  const own = conv.systemPrompt?.trim();
  if (own) parts.push({ source: "conversation", label: "Chat instructions", text: parts.length ? `<user_system_prompt>\n${own}\n</user_system_prompt>` : own, editTarget: { kind: "conversation" } });

  if (ts.mode === "plan" && ts.harness) parts.push({ source: "plan", label: "Plan mode", text: PLAN_MODE_PROMPT, editTarget: null });
  return parts;
}

export function joinSystem(parts: SystemPart[]): string {
  return parts.map((p) => p.text).join("\n\n");
}

export function toContextParts(parts: SystemPart[]): ContextPart[] {
  return parts.map((p) => ({ source: p.source, label: p.label, tokens: estimateTokens(p.text), editTarget: p.editTarget, preview: p.text.slice(0, 400) }));
}
