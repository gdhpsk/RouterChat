// The tool set of one model call: harness detection (§3.4 rule 5), local tools per permission mode, MCP, computer,
// memory (S) and subagents (S).
import type { AgentMode, Conversation, Settings } from "../core/types";
import { mcpStore } from "../state/stores";
import type { ToolDef } from "../providers/types";
import { LOCAL_TOOL_BY_NAME, localToolsForMode } from "./tools/local";
import { collectMcpTools, selectedServers, type McpToolRef } from "./tools/mcp";
import { computerInfo, computerOpts, computerToolDef, type ComputerInfo } from "./tools/computer";
import { MEMORY_TOOL_DEFS } from "./tools/memory";
import { TASK_TOOL_DEF } from "./tools/task";
import type { Runtime } from "./runtime";
import { settings } from "./runtime";

export interface ToolSet {
  harness: boolean;
  mode: AgentMode;
  defs: ToolDef[];
  /** offered local (engine-executed) tool names, incl. memory_* and task */
  local: Set<string>;
  mcp: Map<string, McpToolRef>;
  mcpRefs: McpToolRef[];
  computer: ComputerInfo | null;
}

export function agentModeOf(conv: Conversation, s: Settings = settings()): AgentMode {
  return conv.agentMode ?? s.defaultAgentMode ?? "ask";
}

/** Harness active iff Workspace mode, computer use, or ≥ 1 selected connector that is configured AND enabled (connection state doesn't matter). */
export function harnessOn(conv: Conversation, s: Settings = settings()): boolean {
  if (conv.mode === "workspace") return true;
  if (conv.tools?.computer) return true;
  return selectedServers(conv.tools?.connectors, s.mcpServers ?? []).length > 0;
}

export interface ToolSetOpts {
  /** subagent nesting depth (0 = top level) */
  depth?: number;
  /** servers left out of this turn (still not connected after the wait) */
  skipServers?: Set<string>;
  /** subagent with read-only tools */
  readOnlyTask?: boolean;
}

export async function buildToolSet(rt: Runtime, conv: Conversation, opts: ToolSetOpts = {}): Promise<ToolSet> {
  const s = settings();
  let mode = agentModeOf(conv, s);
  if (opts.readOnlyTask && mode !== "plan") mode = "read-only";
  const harness = harnessOn(conv, s);
  const ts: ToolSet = { harness, mode, defs: [], local: new Set(), mcp: new Map(), mcpRefs: [], computer: null };
  if (!harness) return ts;

  // local tools (Workspace mode)
  if (conv.mode === "workspace" && conv.workspace) {
    for (const name of localToolsForMode(mode)) ts.local.add(name);
  } else if (mode === "plan") {
    ts.local.add("propose_plan");
  }
  if ((opts.depth ?? 0) > 0) ts.local.delete("ask_user");
  if (mode !== "plan" && mode !== "read-only") ts.local.add("create_artifact");
  if (mode !== "plan" && mode !== "read-only" && s.memoryEnabled && !conv.incognito && !opts.readOnlyTask) for (const t of MEMORY_TOOL_DEFS) ts.local.add(t.name);
  if ((opts.depth ?? 0) === 0 && conv.mode === "workspace" && conv.workspace && !conv.incognito && mode !== "plan" && mode !== "read-only") ts.local.add("task");
  for (const name of ts.local) {
    const d = LOCAL_TOOL_BY_NAME.get(name);
    if (d) ts.defs.push({ name: d.name, description: d.description, parameters: d.parameters });
  }
  for (const d of MEMORY_TOOL_DEFS) if (ts.local.has(d.name)) ts.defs.push(d);
  if (ts.local.has("task")) ts.defs.push(TASK_TOOL_DEF);

  // computer
  if (conv.tools?.computer && !opts.readOnlyTask) {
    ts.computer = await computerInfo(rt.call, computerOpts());
    if (ts.computer) ts.defs.push(computerToolDef(ts.computer, mode));
  }

  // connectors
  const servers = selectedServers(conv.tools?.connectors, s.mcpServers ?? []).filter((x) => !opts.skipServers?.has(x.id));
  const mcp = collectMcpTools(servers, mcpStore.get().states, opts.readOnlyTask && mode !== "plan" ? "read-only" : mode);
  ts.mcpRefs = mcp.refs;
  for (const r of mcp.refs) ts.mcp.set(r.fn, r);
  ts.defs.push(...mcp.defs);
  return ts;
}
