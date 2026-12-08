// Subagents (S, W9): the `task` tool runs a nested agent loop with a fresh history (kept in memory, never listed),
// shows progress in the task's tool row, and returns only the final report. Depth 1; the turn loop runs ≤ 3 in parallel.
import type { Annotation, ChatMessage, Conversation, MessageStats, ReasoningDetail, ToolCall } from "../../core/types";
import { uid } from "../../core/format";
import { toolTitle, parseArgs } from "../../core/toolinfo";
import { patchMessage } from "../../state/actions";
import type { ToolDef } from "../../providers/types";
import { getConv, isAbort, errText, settings, type Runtime } from "../runtime";
import { buildToolSet } from "../toolset";
import { joinSystem, systemParts } from "../system";
import { contextLengthOf, resolveHistory } from "../request";
import { performToolCall, type ToolCallContext, type ToolOutcome } from "../turn";
import { recordUsage } from "../usage";

export const TASK_TOOL_DEF: ToolDef = {
  name: "task",
  description:
    "Delegate a self-contained subtask to a subagent that starts with a fresh context, works with tools on its own and returns only a final report. Good for broad searches, reading many files, or research whose details you don't need to keep. Give it a complete prompt: it can't see this conversation. Several task calls in one reply run in parallel (up to 3).",
  parameters: {
    type: "object",
    properties: {
      description: { type: "string", description: "Short label (3-6 words) shown to the user." },
      prompt: { type: "string", description: "The full instructions for the subagent, including what to report back." },
      tools: { type: "string", enum: ["read-only", "inherit"], description: "read-only (default): look but don't change anything. inherit: the same tools and permissions as you." },
      model: { type: "string", description: "Optional model ref (provider:model) for the subagent; default: the current model." },
    },
    required: ["prompt"],
  },
};

const SUBAGENT_PROMPT = [
  "<subagent>",
  "You are a subagent working on one subtask for another agent. You can't ask the user questions.",
  "Work efficiently with the tools, then reply with a concise, complete report of what you found or did (with file paths and key facts). That report is all the other agent will see.",
  "</subagent>",
].join("\n");

const MAX_SUB_STEPS = 30;
const ENGINE_ONLY = new Set(["todo_write", "propose_plan", "create_artifact", "task"]);

export async function runSubagent(rt: Runtime, ctx: ToolCallContext, args: Record<string, unknown>): Promise<ToolOutcome> {
  const parent = getConv(ctx.convId);
  if (!parent) return { status: "error", text: "The conversation no longer exists." };
  const prompt = String(args.prompt ?? "").trim();
  if (!prompt) return { status: "error", text: "task needs a `prompt`." };
  const readOnly = args.tools !== "inherit";
  let model = parent.model;
  if (typeof args.model === "string" && args.model.trim()) {
    const m = args.model.trim();
    model = m.includes(":") ? m : `${rt.providers.parseModelRef(parent.model).providerId}:${m}`;
  }
  const child: Conversation = { ...parent, systemPrompt: "", todos: undefined, plan: undefined, agentMode: readOnly ? "read-only" : parent.agentMode };
  delete child.assistantId;
  const ts = await buildToolSet(rt, child, { depth: 1, readOnlyTask: readOnly });
  for (const n of ENGINE_ONLY) ts.local.delete(n);
  ts.defs = ts.defs.filter((d) => !ENGINE_ONLY.has(d.name));
  const ctxLen = contextLengthOf(rt, model);
  const system = `${joinSystem(await systemParts(rt, child, ts, [], ctxLen))}\n\n${SUBAGENT_PROMPT}`;

  const label = String(args.description ?? "").trim() || prompt.slice(0, 60);
  const progress: string[] = [`Subagent: ${label}`];
  const showProgress = () => {
    if (ctx.toolMsgId) patchMessage(ctx.convId, ctx.toolMsgId, { content: progress.join("\n") }, { persist: "none" });
  };
  showProgress();

  const now = rt.now();
  const mk = (m: Partial<ChatMessage> & Pick<ChatMessage, "role" | "content">, i: number): ChatMessage => ({ id: uid(), convId: parent.id, parentId: null, seq: i, createdAt: now, ...m });
  const history: ChatMessage[] = [mk({ role: "user", content: prompt }, 0)];
  let cost = 0;
  let estimated = false;
  let finalText = "";
  const signal = ctx.signal ?? ctx.run.ctrl.signal;
  const maxSteps = Math.min(MAX_SUB_STEPS, Math.max(1, settings().maxAgentSteps || MAX_SUB_STEPS));
  try {
    for (let step = 0; step < maxSteps; step++) {
      if (signal.aborted) return { status: "cancelled", text: "Cancelled: the user stopped the agent.", cost };
      const request = rt.providers.buildChatRequest({
        ref: model,
        system,
        messages: await resolveHistory(history, ctxLen),
        params: { enabled: {}, values: {}, extraBody: "" },
        webSearch: false,
        tools: ts.defs,
        convId: parent.id,
      });
      let content = "";
      let reasoningDetails: ReasoningDetail[] = [];
      let annotations: Annotation[] = [];
      let toolCalls: ToolCall[] = [];
      let stats: MessageStats = { ref: model };
      await rt.providers.runModel({
        request,
        signal,
        onDelta: (d) => {
          if (d.content) content += d.content;
          if (d.reasoningDetails?.length) reasoningDetails = [...reasoningDetails, ...d.reasoningDetails];
          if (d.annotations?.length) annotations = [...annotations, ...d.annotations];
          if (d.toolCalls) toolCalls = d.toolCalls;
        },
        onMeta: (m) => {
          stats = { ...stats, ...m };
        },
      });
      const asst = mk({ role: "assistant", content, toolCalls: toolCalls.length ? toolCalls : undefined, reasoningDetails: reasoningDetails.length ? reasoningDetails : undefined, stats }, history.length);
      history.push(asst);
      recordUsage(parent.id, asst, rt.budget);
      cost += stats.cost ?? 0;
      estimated = estimated || !!stats.costEstimated;
      if (!toolCalls.length) {
        finalText = content.trim();
        break;
      }
      for (const tc of toolCalls) {
        if (signal.aborted) break;
        const { args: a } = parseArgs(tc.function.arguments);
        const t = toolTitle(tc.function.name, a);
        progress.push(`· ${t.verb}${t.target ? ` ${t.target}` : ""}`.slice(0, 200));
        showProgress();
        const out = await performToolCall(rt, { ...ctx, tc: { ...tc, id: `${ctx.tc.id}.${tc.id}` }, ts, sub: true });
        if (out.changed && out.status === "ok") rt.emit({ type: "files:changed", convId: parent.id, turnId: ctx.run.turnId, root: out.changed.root, paths: out.changed.paths });
        history.push(mk({ role: "tool", toolCallId: tc.id, toolName: tc.function.name, content: out.text, toolImages: out.images, toolStatus: out.status }, history.length));
      }
      if (step === maxSteps - 1) finalText = `${content.trim()}\n\n[The subagent stopped after ${maxSteps} steps.]`.trim();
    }
  } catch (e) {
    if (signal.aborted || isAbort(e)) return { status: "cancelled", text: "Cancelled: the user stopped the agent.", cost, costEstimated: estimated };
    return { status: "error", text: `The subagent failed: ${errText(e)}`, cost, costEstimated: estimated };
  }
  return { status: "ok", text: finalText || "(the subagent returned no report)", cost, costEstimated: estimated };
}
