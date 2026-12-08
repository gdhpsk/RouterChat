// Tool presentation helpers (P01, pure): ports of v0.3 agent.ts / computer.ts / mcp.ts labels.
import type { AgentMode, ApprovalRisk } from "./types";

export const MODE_INFO: Record<AgentMode, { label: string; hint: string; risk: "neutral" | "info" | "danger" }> = {
  plan: { label: "Plan", hint: "Reads and researches, then proposes a plan for your approval before changing anything", risk: "info" },
  "read-only": { label: "Read only", hint: "Can look at files and search; cannot change anything or run commands", risk: "neutral" },
  ask: { label: "Ask first", hint: "Reads freely; asks before editing files or running commands", risk: "neutral" },
  "auto-edit": { label: "Auto-edit", hint: "Edits files in the folder freely; asks before running commands", risk: "info" },
  full: { label: "Full access", hint: "Edits and runs commands without asking. Use with care.", risk: "danger" },
};

/** Ordered list for permission pickers. */
export const AGENT_MODES: AgentMode[] = ["plan", "read-only", "ask", "auto-edit", "full"];

/** Local tools that never change anything (offered in plan / read-only modes). */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "list_directory",
  "read_file",
  "view_image",
  "file_info",
  "find_files",
  "search_text",
  "fetch_url",
]);

/** Tools whose results carry a file change (checkpoints, undo). */
export const FILE_CHANGE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "delete_path", "move_path", "make_directory"]);

/** Every tool the engine executes locally (v0.3 harness + v1 additions). */
export const LOCAL_TOOLS: ReadonlySet<string> = new Set([
  ...READ_ONLY_TOOLS,
  ...FILE_CHANGE_TOOLS,
  "run_command",
  "command_output",
  "kill_command",
  "todo_write",
  "propose_plan",
  "create_artifact",
  "memory_add",
  "memory_update",
  "memory_delete",
  "task",
]);

export const COMPUTER_TOOL = "computer";
/** Computer actions that only look at the screen. */
export const OBSERVE_ACTIONS: ReadonlySet<string> = new Set(["screenshot", "zoom", "cursor_position", "wait"]);

export function isLocalTool(name: string): boolean {
  return LOCAL_TOOLS.has(name);
}

export function isMcpTool(name: string): boolean {
  return name.startsWith("mcp__");
}

export function isComputerTool(name: string): boolean {
  return name === COMPUTER_TOOL;
}

/** "mcp__github__create_issue" → { server: "github", tool: "create_issue" } (server/tool are the sanitized names). */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!isMcpTool(name)) return null;
  const rest = name.slice(5);
  const i = rest.indexOf("__");
  if (i <= 0) return null;
  const tool = rest.slice(i + 2);
  if (!tool) return null;
  return { server: rest.slice(0, i), tool };
}

/** Provider-safe function name for an MCP tool (^[a-zA-Z0-9_-]{1,64}$), identical to v0.3 mcpFnName. */
export function mcpFnName(server: string, tool: string): string {
  const clean = (x: string) => x.replace(/[^a-zA-Z0-9_-]/g, "_");
  const full = `mcp__${clean(server)}__${clean(tool)}`;
  if (full.length <= 64) return full;
  let h = 0;
  for (const c of full) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const hs = h.toString(36).slice(0, 6);
  return `${full.slice(0, 64 - hs.length - 1)}_${hs}`;
}

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
const p = (v: unknown) => str(v).replace(/\\/g, "/");
const coord = (v: unknown) => (Array.isArray(v) ? `(${v.map((n) => Math.round(Number(n))).join(", ")})` : "");

export function computerTitle(a: Record<string, unknown>): { verb: string; target: string } {
  const at = coord(a.coordinate);
  switch (a.action) {
    case "screenshot":
      return { verb: "Screenshot", target: a.display ? `display ${str(a.display)}` : "" };
    case "zoom":
      return { verb: "Zoom", target: Array.isArray(a.region) ? `[${a.region.map((n) => Math.round(Number(n))).join(", ")}]` : "" };
    case "type":
      return { verb: "Type", target: str(a.text) };
    case "key":
    case "hold_key":
      return { verb: a.action === "key" ? "Press" : "Hold", target: str(a.text) };
    case "scroll":
      return { verb: `Scroll ${str(a.scroll_direction) || "down"}`, target: at };
    case "wait":
      return { verb: "Wait", target: `${a.duration ?? 1}s` };
    case "cursor_position":
      return { verb: "Mouse position", target: "" };
    case "left_click_drag":
      return { verb: "Drag", target: `${a.start_coordinate ? `${coord(a.start_coordinate)} ` : ""}→ ${at}` };
    default: {
      const verb = str(a.action || "act").replace(/_/g, " ").replace("left ", "");
      return { verb: (verb[0]?.toUpperCase() ?? "") + verb.slice(1), target: `${at}${a.modifiers ? ` + ${str(a.modifiers)}` : ""}` };
    }
  }
}

/** Sentence used in approval reasons, e.g. "double-clicks at (10, 20) on your screen". Port of v0.3 describeComputerAction. */
export function describeComputerAction(a: Record<string, unknown>): string {
  const at = Array.isArray(a.coordinate) ? ` at ${coord(a.coordinate)}` : "";
  switch (a.action) {
    case "left_click":
    case "double_click":
    case "triple_click":
    case "right_click":
    case "middle_click":
      return `${str(a.action).replace("_", "-").replace("left-", "")}s${at}${a.modifiers ? ` holding ${str(a.modifiers)}` : ""} on your screen`;
    case "mouse_move":
      return `moves your mouse${at}`;
    case "left_click_drag":
      return `drags with your mouse${at ? ` to${at.slice(3)}` : ""}`;
    case "left_mouse_down":
    case "left_mouse_up":
      return `${a.action === "left_mouse_down" ? "presses" : "releases"} the left mouse button${at}`;
    case "scroll":
      return `scrolls ${str(a.scroll_direction) || "down"}${at}`;
    case "type":
      return `types "${str(a.text).slice(0, 80)}${str(a.text).length > 80 ? "…" : ""}"`;
    case "key":
      return `presses ${str(a.text)}`;
    case "hold_key":
      return `holds ${str(a.text)} for ${a.duration ?? 1}s`;
    case "screenshot":
    case "zoom":
      return "takes a screenshot";
    case "cursor_position":
      return "reads the mouse position";
    case "wait":
      return `waits ${a.duration ?? 1}s`;
    default:
      return `performs "${str(a.action)}" on your screen`;
  }
}

/**
 * Short label for a tool row. MCP rows can pass the configured server name and the tool's own title
 * (from mcpStore) through `mcp`; otherwise the sanitized names from the function name are used.
 */
export function toolTitle(name: string, args: Record<string, unknown>, mcp?: { serverName?: string; toolTitle?: string }): { verb: string; target: string } {
  const a = args ?? {};
  if (isComputerTool(name)) return computerTitle(a);
  if (isMcpTool(name)) {
    const parsed = parseMcpToolName(name);
    const first = Object.values(a).find((v) => typeof v === "string" && v.length < 120) as string | undefined;
    const verb = mcp?.toolTitle || parsed?.tool || name;
    const server = mcp?.serverName || parsed?.server || "mcp";
    return { verb, target: `${server}${first ? ` · ${first}` : ""}` };
  }
  switch (name) {
    case "list_directory":
      return { verb: "List", target: p(a.path || ".") };
    case "read_file":
      return { verb: "Read", target: p(a.path) + (a.pages ? ` · pages ${str(a.pages)}` : a.offset ? ` :${str(a.offset)}` : "") };
    case "view_image":
      return { verb: "View image", target: p(a.path) };
    case "file_info":
      return { verb: "Inspect", target: p(a.path) };
    case "find_files":
      return { verb: "Find", target: `${str(a.pattern)}${a.path ? ` in ${p(a.path)}` : ""}` };
    case "search_text":
      return { verb: "Search", target: `/${str(a.pattern)}/${a.glob ? ` in ${str(a.glob)}` : ""}` };
    case "write_file":
      return { verb: "Write", target: p(a.path) };
    case "edit_file":
      return { verb: "Edit", target: p(a.path) };
    case "delete_path":
      return { verb: "Delete", target: p(a.path) };
    case "move_path":
      return { verb: "Move", target: `${p(a.from)} → ${p(a.to)}` };
    case "make_directory":
      return { verb: "Create folder", target: p(a.path) };
    case "run_command":
      return { verb: a.background ? "Start" : "Run", target: str(a.command) };
    case "command_output":
      return { verb: "Check output", target: str(a.id) };
    case "kill_command":
      return { verb: "Stop process", target: str(a.id) };
    case "fetch_url":
      return { verb: "Fetch", target: str(a.url) };
    case "todo_write":
      return { verb: "Update plan", target: "" };
    case "propose_plan":
      return { verb: "Propose plan", target: "" };
    case "create_artifact":
      return { verb: "Create artifact", target: str(a.title) };
    case "memory_add":
      return { verb: "Remember", target: str(a.text).slice(0, 80) };
    case "memory_update":
      return { verb: "Update memory", target: str(a.text).slice(0, 80) };
    case "memory_delete":
      return { verb: "Forget", target: str(a.id) };
    case "task":
      return { verb: "Subagent", target: str(a.description) };
    default:
      return { verb: name, target: "" };
  }
}

/** Risk class of a call (approval card styling). */
export function toolRisk(name: string, args: Record<string, unknown>): ApprovalRisk {
  if (isComputerTool(name)) return OBSERVE_ACTIONS.has(str(args?.action)) ? "read" : "computer";
  if (isMcpTool(name)) return "external";
  if (FILE_CHANGE_TOOLS.has(name)) return "write";
  switch (name) {
    case "run_command":
    case "kill_command":
      return "exec";
    case "fetch_url":
      return "network";
    case "memory_add":
    case "memory_update":
    case "memory_delete":
    case "create_artifact":
      return "write";
    default:
      return READ_ONLY_TOOLS.has(name) || LOCAL_TOOLS.has(name) ? "read" : "external";
  }
}

export function parseArgs(raw: string): { args: Record<string, unknown>; error?: string } {
  if (!raw || !raw.trim()) return { args: {} };
  try {
    const v: unknown = JSON.parse(raw);
    return { args: v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {} };
  } catch (e) {
    return { args: {}, error: `Invalid JSON arguments: ${(e as Error).message}` };
  }
}
