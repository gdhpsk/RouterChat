// Memory (S, O5): user-visible facts injected into the system prompt, and the model's memory_add/update/delete tools.
import type { AgentMode, Conversation, MemoryItem } from "../../core/types";
import { uid } from "../../core/format";
import { estimateTokens } from "../../search/index";
import { deleteMemory, upsertMemory } from "../../state/library";
import { libraryStore } from "../../state/stores";
import type { ToolDef } from "../../providers/types";

export const MEMORY_TOOLS = ["memory_add", "memory_update", "memory_delete"] as const;
export const MEMORY_TOKEN_BUDGET = 2000;

export const MEMORY_TOOL_DEFS: ToolDef[] = [
  {
    name: "memory_add",
    description:
      "Remember a durable fact about the user or their work for future conversations (preferences, names, conventions). Keep it short and self-contained. Don't store secrets or anything the user wouldn't expect you to keep.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "The fact, one sentence." },
        scope: { type: "string", enum: ["global", "project"], description: "\"project\" keeps it to the current project (default when the chat is in a project)." },
      },
      required: ["text"],
    },
  },
  {
    name: "memory_update",
    description: "Change a remembered fact (use the id shown in the memory list).",
    parameters: { type: "object", properties: { id: { type: "string", description: "Memory id." }, text: { type: "string", description: "New text." } }, required: ["id", "text"] },
  },
  {
    name: "memory_delete",
    description: "Forget a remembered fact (use the id shown in the memory list).",
    parameters: { type: "object", properties: { id: { type: "string", description: "Memory id." } }, required: ["id"] },
  },
];

export function isMemoryTool(name: string): boolean {
  return (MEMORY_TOOLS as readonly string[]).includes(name);
}

/** Memory tools ask in Ask first; run freely in Auto-edit and Full access; are not offered in Plan / Read-only. */
export function memoryNeedsApproval(mode: AgentMode, alwaysAllow: string[], name: string): string | null {
  if (mode === "full" || mode === "auto-edit") return null;
  if (alwaysAllow.includes(name)) return null;
  return name === "memory_delete" ? "removes something from your memory" : "saves something to your memory";
}

/** Facts visible to a conversation: global + its project's, newest first. */
export function memoryFor(conv: Conversation): MemoryItem[] {
  const all = Object.values(libraryStore.get().memory);
  return all
    .filter((m) => m.scope === "global" || (typeof m.scope === "object" && conv.projectId && m.scope.projectId === conv.projectId))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Memory block for the system prompt (≤ 2k tokens), or "" when there is nothing to say. */
export function memoryPrompt(conv: Conversation, withIds: boolean): string {
  const items = memoryFor(conv);
  if (!items.length) return "";
  const lines: string[] = [];
  let used = 0;
  for (const m of items) {
    const line = withIds ? `- [${m.id}] ${m.text}` : `- ${m.text}`;
    const t = estimateTokens(line);
    if (used + t > MEMORY_TOKEN_BUDGET) break;
    lines.push(line);
    used += t;
  }
  return ["<memory>", "Things the user asked you to remember (use them when relevant):", ...lines, "</memory>"].join("\n");
}

export function executeMemoryTool(name: string, args: Record<string, unknown>, conv: Conversation, now: number): { text: string; status: "ok" | "error" } {
  const text = String(args.text ?? "").trim();
  switch (name) {
    case "memory_add": {
      if (!text) return { text: "Nothing to remember: text is empty.", status: "error" };
      const scope: MemoryItem["scope"] = args.scope === "global" || !conv.projectId ? "global" : { projectId: conv.projectId };
      const item: MemoryItem = { id: uid(), text: text.slice(0, 1000), scope, source: "model", convId: conv.id, createdAt: now, updatedAt: now };
      upsertMemory(item);
      return { text: `Remembered (id ${item.id}).`, status: "ok" };
    }
    case "memory_update": {
      const cur = libraryStore.get().memory[String(args.id ?? "")];
      if (!cur) return { text: `No memory with id ${String(args.id ?? "")}.`, status: "error" };
      if (!text) return { text: "Text is empty.", status: "error" };
      upsertMemory({ ...cur, text: text.slice(0, 1000), updatedAt: now });
      return { text: "Memory updated.", status: "ok" };
    }
    case "memory_delete": {
      const id = String(args.id ?? "");
      if (!libraryStore.get().memory[id]) return { text: `No memory with id ${id}.`, status: "error" };
      deleteMemory(id);
      return { text: "Memory deleted.", status: "ok" };
    }
    default:
      return { text: `Unknown memory tool ${name}`, status: "error" };
  }
}
