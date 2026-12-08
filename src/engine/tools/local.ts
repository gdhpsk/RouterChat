// Local agent tools (port of v0.3 agent.ts TOOL_DEFS / executeTool / needsApproval / prompts), extended with
// propose_plan, create_artifact and todo_write semantics for v1. Every Rust call goes through the injected `call`.
import { Channel } from "@tauri-apps/api/core";
import type { AgentMode, ShellKind, Todo } from "../../core/types";
import type { CommandStreamEvent } from "../../core/rust";
import { isTauri } from "../../core/tauri";
import { MODE_INFO } from "../../core/toolinfo";
import type { CallFn, EnvInfo } from "../runtime";

export type ToolKind = "read" | "write" | "exec" | "safe" | "memory";

export interface LocalToolSpec {
  name: string;
  kind: ToolKind;
  description: string;
  parameters: Record<string, unknown>;
  /** argument names that hold file-system paths (checked against the workspace) */
  pathArgs?: string[];
}

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
const bool = (description: string) => ({ type: "boolean", description });

export const LOCAL_TOOL_DEFS: LocalToolSpec[] = [
  {
    name: "list_directory",
    kind: "read",
    pathArgs: ["path"],
    description: "List files and folders as an indented tree (respects .gitignore; large folders like node_modules are not expanded). Start here to get oriented.",
    parameters: { type: "object", properties: { path: str("Folder, relative to the workspace. Default: workspace root."), depth: int("How many levels deep (1-8, default 2).") } },
  },
  {
    name: "read_file",
    kind: "read",
    pathArgs: ["path"],
    description:
      "Read a file with line numbers, in windows sized to fit (about 40k characters by default; the result says exactly how to continue). Also extracts text from PDF, Word (.docx), PowerPoint (.pptx), Excel/ODS spreadsheets (CSV per sheet) and Jupyter notebooks. PDFs are read by page: the first read shows the outline (table of contents with page numbers) when the PDF has one; then request specific pages, e.g. pages=\"120-135\", instead of reading a huge PDF front to back. Text files and other documents page by line with offset/limit. For images use view_image.",
    parameters: {
      type: "object",
      properties: {
        path: str("File path, relative to the workspace or absolute."),
        pages: str("PDF only: pages to read, e.g. \"5\", \"10-20\", \"1-3, 40-\" (open end = to the last page)."),
        offset: int("Text and non-PDF documents: 1-based line to start at."),
        limit: int("Text and non-PDF documents: max lines to return (default 2000)."),
        max_chars: int("Output budget in characters (default 40000, max 58000). Lower it to skim cheaply."),
      },
      required: ["path"],
    },
  },
  {
    name: "view_image",
    kind: "read",
    pathArgs: ["path"],
    description: "Look at an image file (png, jpg, gif, webp, bmp). The image is shown to you after the tool result.",
    parameters: { type: "object", properties: { path: str("Image path.") }, required: ["path"] },
  },
  {
    name: "file_info",
    kind: "read",
    pathArgs: ["path"],
    description: "Metadata for a file or folder: size, type, modified time, PDF page count, spreadsheet sheets, line count, etc.",
    parameters: { type: "object", properties: { path: str("Path to inspect.") }, required: ["path"] },
  },
  {
    name: "find_files",
    kind: "read",
    pathArgs: ["path"],
    description: "Find files by glob pattern, newest first. Patterns without '/' match file names (e.g. '*.pdf'); with '/' they match paths (e.g. 'src/**/*.ts').",
    parameters: { type: "object", properties: { pattern: str("Glob pattern."), path: str("Folder to search in (default: workspace).") }, required: ["pattern"] },
  },
  {
    name: "search_text",
    kind: "read",
    pathArgs: ["path"],
    description: "Search file contents with a regular expression (like ripgrep). Returns path:line: text. Skips binary, gitignored and very large files.",
    parameters: {
      type: "object",
      properties: {
        pattern: str("Regular expression (Rust regex syntax)."),
        path: str("File or folder to search (default: workspace)."),
        glob: str("Only search files matching this glob, e.g. '*.py'."),
        case_sensitive: bool("Default false."),
        context: int("Lines of context around each match (0-5)."),
        max_results: int("Default 100."),
      },
      required: ["pattern"],
    },
  },
  {
    name: "write_file",
    kind: "write",
    pathArgs: ["path"],
    description: "Create or overwrite a file with the full content given. Creates parent folders. Prefer edit_file for changes to existing files.",
    parameters: { type: "object", properties: { path: str("File path."), content: str("Complete file content.") }, required: ["path", "content"] },
  },
  {
    name: "edit_file",
    kind: "write",
    pathArgs: ["path"],
    description:
      "Make exact string replacements in a file. Each old_string must match the file exactly (including indentation) and be unique unless replace_all is true. Read the file first. Several edits are applied in order, all or nothing.",
    parameters: {
      type: "object",
      properties: {
        path: str("File to edit."),
        edits: {
          type: "array",
          description: "Replacements to apply in order.",
          items: {
            type: "object",
            properties: { old_string: str("Exact text to replace."), new_string: str("Replacement text."), replace_all: bool("Replace every occurrence.") },
            required: ["old_string", "new_string"],
          },
        },
      },
      required: ["path", "edits"],
    },
  },
  {
    name: "delete_path",
    kind: "write",
    pathArgs: ["path"],
    description: "Delete a file or folder (a backup is kept so the user can undo).",
    parameters: { type: "object", properties: { path: str("Path to delete.") }, required: ["path"] },
  },
  {
    name: "move_path",
    kind: "write",
    pathArgs: ["from", "to"],
    description: "Move or rename a file or folder.",
    parameters: { type: "object", properties: { from: str("Current path."), to: str("New path.") }, required: ["from", "to"] },
  },
  {
    name: "make_directory",
    kind: "write",
    pathArgs: ["path"],
    description: "Create a folder (and parents).",
    parameters: { type: "object", properties: { path: str("Folder to create.") }, required: ["path"] },
  },
  {
    name: "run_command",
    kind: "exec",
    pathArgs: ["cwd"],
    description:
      "Run a shell command in the workspace and return its output and exit code. On Windows this is PowerShell. Use background=true for long-running things like dev servers or watchers, then read output with command_output and stop with kill_command. Avoid interactive commands.",
    parameters: {
      type: "object",
      properties: {
        command: str("The command line to run."),
        cwd: str("Working directory relative to the workspace (default: root)."),
        timeout_seconds: int("Foreground timeout, default 120, max 1800."),
        background: bool("Start without waiting for it to finish."),
        description: str("Short description of what the command does, shown to the user."),
      },
      required: ["command"],
    },
  },
  {
    name: "command_output",
    kind: "safe",
    description: "Read new output from a background command started with run_command (use the id it returned).",
    parameters: { type: "object", properties: { id: str("Process id from run_command."), all: bool("Return the full buffered output instead of only new output.") }, required: ["id"] },
  },
  {
    name: "kill_command",
    kind: "safe",
    description: "Stop a background command started with run_command.",
    parameters: { type: "object", properties: { id: str("Process id from run_command.") }, required: ["id"] },
  },
  {
    name: "fetch_url",
    kind: "read",
    description: "Fetch a web page (converted to readable text), a PDF (text extracted) or an image from a URL.",
    parameters: { type: "object", properties: { url: str("http(s) URL."), max_chars: int("Max characters to return (default 40000)."), raw: bool("Return raw HTML instead of text.") }, required: ["url"] },
  },
  {
    name: "todo_write",
    kind: "safe",
    description:
      "Create or update your task list for multi-step work. Send the complete list each time; keep exactly one item in_progress while working. The user sees it live.",
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: { content: str("Short imperative task."), status: { type: "string", enum: ["pending", "in_progress", "completed"] } },
            required: ["content", "status"],
          },
        },
      },
      required: ["todos"],
    },
  },
  {
    name: "propose_plan",
    kind: "safe",
    description:
      "Present your plan to the user for approval. Call this once you have researched enough to plan the work. The plan is shown as a card with Approve and Revise buttons and your turn ends here; don't change anything before the plan is approved.",
    parameters: {
      type: "object",
      properties: { markdown: str("The plan in Markdown: the goal, numbered steps, files to change, risks, and how you will verify the result.") },
      required: ["markdown"],
    },
  },
  {
    name: "create_artifact",
    kind: "safe",
    description:
      "Show a self-contained document, web page, SVG, Mermaid diagram, React component or code file in the Artifacts pane next to the chat, where the user can preview, copy and save it. Reuse the same id to publish a new version of an artifact you created earlier.",
    parameters: {
      type: "object",
      properties: {
        id: str("Id of an existing artifact to update; omit to create a new one."),
        type: { type: "string", enum: ["html", "svg", "mermaid", "markdown", "code", "react"], description: "Kind of content." },
        title: str("Short title, e.g. \"Pricing page\"."),
        content: str("The complete content (a full HTML document, SVG markup, Mermaid source, Markdown, or code)."),
        language: str("Code artifacts: the language id, e.g. \"python\"."),
      },
      required: ["type", "title", "content"],
    },
  },
  {
    name: "ask_user",
    kind: "safe",
    description:
      "Ask the user 1–4 structured multiple-choice questions to clarify requirements or preferences before proceeding. Each question has 2–6 concise options. Use this instead of guessing when important choices are ambiguous.",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          description: "1 to 4 questions to present to the user.",
          items: {
            type: "object",
            properties: {
              id: str("Unique short identifier for this question (e.g. 'framework', 'scope')."),
              question: str("The question text shown to the user."),
              header: str("Optional short chip/tab header (1–3 words)."),
              multiSelect: bool("Allow selecting multiple options (default false)."),
              options: {
                type: "array",
                description: "2 to 6 answer choices.",
                items: {
                  type: "object",
                  properties: {
                    label: str("Short option label."),
                    description: str("Optional brief explanation of this option."),
                  },
                  required: ["label"],
                },
              },
            },
            required: ["id", "question", "options"],
          },
        },
      },
      required: ["questions"],
    },
  },
];

export const LOCAL_TOOL_BY_NAME = new Map(LOCAL_TOOL_DEFS.map((t) => [t.name, t]));

/** Read-only file tools offered in Plan and Read-only modes (§3.4 "Tool sets by permission mode"). */
const READ_TOOLS = LOCAL_TOOL_DEFS.filter((t) => t.kind === "read").map((t) => t.name);

/** Local tool names offered in a permission mode (Workspace mode). */
export function localToolsForMode(mode: AgentMode): string[] {
  switch (mode) {
    case "plan":
      return [...READ_TOOLS, "todo_write", "propose_plan", "ask_user"];
    case "read-only":
      return [...READ_TOOLS, "todo_write", "command_output", "kill_command", "ask_user"];
    default:
      return LOCAL_TOOL_DEFS.filter((t) => t.name !== "propose_plan").map((t) => t.name);
  }
}

/* ───────────────────────── approval policy (§3.4 table) */

/** Shell operators that chain, redirect, or open PowerShell scriptblocks: never auto-approved by a prefix rule. */
const CHAINING = /[;&|`<>{}\n\r]|\$\(/;

/** Inline/encoded execution or dynamic evaluation constructs that must never be silently prefix-approved. */
const UNSAFE_PREFIX_PATTERNS: RegExp[] = [
  // PowerShell Invoke-Expression / iex (also catches Module\Invoke-Expression)
  /\b(?:invoke-expression|iex)\b/i,
  // PowerShell encoded/inline command flags (-enc, -encodedcommand, -ec, -command)
  /(?:^|\s)(?:--?|\/)(?:enc(?:odedcommand)?|ec|command)(?=$|\s|=|:|["'])/i,
  // Python inline execution: python -c / python3 -c
  /(?:^|\s|[/\\]|["'])python(?:\d+(?:\.\d+)*)?(?:\.exe)?["']?\s+(?:.*\s)?-c(?=$|\s|["'])/i,
  // Node inline execution: node -e / node --eval / node -p / node --print
  /(?:^|\s|[/\\]|["'])node(?:\.exe)?["']?\s+(?:.*\s)?(?:-e(?=$|\s|["'])|--eval(?=$|\s|=)|-p(?=$|\s|["'])|--print(?=$|\s|=))/i,
  // PowerShell / pwsh short inline flags: pwsh -c / powershell -c (and -e / -en / -enc / -co...)
  /(?:^|\s|[/\\]|["'])(?:pwsh|powershell)(?:\.exe)?["']?\s+(?:.*\s)?(?:--?|\/)(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?|e(?:c|n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)(?=$|\s|=|:|["'])/i,
  // Git config injection: git -c / git --config (case-sensitive -c so `git -C dir status` still works)
  /(?:^|\s|[/\\]|["'])[gG][iI][tT](?:\.exe)?["']?\s+(?:.*\s)?(?:-c(?=$|\s|=|["'])|--[cC][oO][nN][fF][iI][gG](?=$|\s|=|-))/,
];

/** true when a command contains chaining, scriptblocks, or inline/encoded execution unsafe for prefix auto-approval. */
export function isUnsafePrefixCommand(command: string): boolean {
  return CHAINING.test(command) || UNSAFE_PREFIX_PATTERNS.some((re) => re.test(command));
}

export function firstWord(command: string): string {
  return command.trim().split(/\s+/)[0] ?? "";
}

/** "always allow" key for a call (what `decide("always")` stores). */
export function alwaysKeyFor(name: string, args: Record<string, unknown>): string {
  if (name === "run_command") {
    const w = firstWord(String(args.command ?? "")).toLowerCase();
    return w ? `run_command:${w}` : "run_command";
  }
  return name;
}

/** true when a command is allowed by the user's settings.commandAllow prefixes or a run_command always-allow key. */
export function commandAllowed(command: string, commandAllow: string[], alwaysAllow: string[]): boolean {
  if (alwaysAllow.includes("run_command")) return true; // legacy v0.3 key: all commands
  const cmd = command.trim();
  if (!cmd || isUnsafePrefixCommand(cmd)) return false;
  const lower = cmd.toLowerCase();
  for (const raw of commandAllow) {
    const p = raw.trim().toLowerCase();
    if (!p) continue;
    if (lower === p || lower.startsWith(p + " ") || lower.startsWith(p + "\t")) return true;
  }
  const w = firstWord(lower);
  return alwaysAllow.some((k) => k.toLowerCase() === `run_command:${w}`);
}

/**
 * Why a local tool call needs approval, or null when it can run. `outside` = paths outside the workspace.
 * Plan / Read-only never offer write tools; the caller refuses them before asking.
 */
export function localNeedsApproval(
  name: string,
  args: Record<string, unknown>,
  mode: AgentMode,
  outside: boolean,
  opts: { alwaysAllow: string[]; commandAllow: string[] },
): string | null {
  const def = LOCAL_TOOL_BY_NAME.get(name);
  if (!def) return null;
  if (mode === "full") return null;
  if (outside) return "accesses a path outside the workspace";
  if (def.kind === "exec") {
    if (commandAllowed(String(args.command ?? ""), opts.commandAllow, opts.alwaysAllow)) return null;
    return "runs a command on your computer";
  }
  if (opts.alwaysAllow.includes(name)) return null;
  if (def.kind === "write") return mode === "ask" ? (name === "delete_path" ? "deletes files" : name === "move_path" ? "moves files" : "changes files") : null;
  if (name === "fetch_url" && mode === "ask") return "fetches a web page";
  return null;
}

/* ───────────────────────── system prompts */

function shellLabel(shell: ShellKind | undefined, env: EnvInfo | null): { name: string; hint: string } {
  switch (shell) {
    case "pwsh":
      return { name: "PowerShell 7 (pwsh)", hint: "Commands run in PowerShell 7 (pwsh): use PowerShell syntax ($env:VAR, Get-ChildItem)." };
    case "git-bash":
      return { name: "Git Bash", hint: "Commands run in Git Bash (POSIX sh/bash syntax)." };
    case "cmd":
      return { name: "Command Prompt (cmd.exe)", hint: "Commands run in Windows cmd.exe: use cmd syntax (%VAR%, dir)." };
    case "wsl":
      return { name: "WSL", hint: "Commands run inside WSL (POSIX bash/sh syntax)." };
    case "powershell":
      return { name: "Windows PowerShell 5.1", hint: "Commands run in Windows PowerShell 5.1: use PowerShell syntax (e.g. `;` not `&&`, Get-ChildItem, $env:VAR)." };
    default:
      return {
        name: env?.shell ?? "unknown",
        hint: env?.shell === "PowerShell" ? "Commands run in Windows PowerShell 5.1: use PowerShell syntax (e.g. `;` not `&&`, Get-ChildItem, $env:VAR)." : "Commands run in the system shell.",
      };
  }
}

export function agentSystemPrompt(opts: { workspace: string; env: EnvInfo | null; mode: AgentMode; todos?: Todo[]; date: string; shell?: ShellKind }): string {
  const { workspace, env, mode } = opts;
  const sh = shellLabel(opts.shell, env);
  const lines = [
    "You are an autonomous coding and research agent working directly on the user's computer through tools. You can read and search files (including PDFs, Word, PowerPoint, spreadsheets and images), edit files, run shell commands and fetch web pages.",
    "",
    "<environment>",
    `Workspace folder: ${workspace}`,
    `OS: ${env?.os ?? "unknown"} (${env?.arch ?? "?"}); shell for run_command: ${sh.name}`,
    `Date: ${opts.date}`,
    `Permission mode: ${MODE_INFO[mode].label} — ${MODE_INFO[mode].hint}.`,
    "</environment>",
    "",
    "How to work:",
    "- Get oriented before acting: list_directory, find_files and search_text are cheap. Read a file before editing it.",
    "- Paths may be relative to the workspace. Stay inside the workspace unless the user asks otherwise.",
    "- Prefer edit_file with small, exact, unique old_string snippets over rewriting whole files.",
    "- For multi-step tasks keep a todo list with todo_write and update it as you go.",
    "- Run tests/builds/linters with run_command to verify your work when relevant. Use background=true for servers and watchers, then check command_output.",
    `- ${sh.hint}`,
    "- If a tool call is denied, don't retry it the same way; adjust or ask the user.",
    "- Be concise. When finished, briefly summarize what you did and anything the user should check.",
  ];
  if (opts.todos?.length) {
    lines.push("", "Current todo list:", ...opts.todos.map((t) => `- [${t.status === "completed" ? "x" : t.status === "in_progress" ? "~" : " "}] ${t.content}`));
  }
  return lines.join("\n");
}

/** System prompt for chats that have tools (connectors, computer use) but no workspace folder. */
export function toolsSystemPrompt(env: EnvInfo | null, mode: AgentMode, date: string): string {
  return [
    "You are a capable assistant that can act on the user's computer and external services through tools.",
    "",
    "<environment>",
    `OS: ${env?.os ?? "unknown"} (${env?.arch ?? "?"})`,
    `Date: ${date}`,
    `Permission mode: ${MODE_INFO[mode].label}. Some actions may need the user's approval; if a tool call is denied, don't retry it the same way.`,
    "</environment>",
    "",
    "- Use tools when they help, and check each result before moving on.",
    "- Be concise. When finished, briefly summarize what you did and anything the user should check.",
  ].join("\n");
}

export const PLAN_MODE_PROMPT = [
  "<plan_mode>",
  "You are in Plan mode. Research the task with the read-only tools, but do not change anything: no edits, no commands that modify state.",
  "When you understand what needs to be done, call propose_plan with a concise Markdown plan (goal, numbered steps, files to change, risks, how you will verify).",
  "Your turn ends when you propose the plan. The user will approve it (then you execute it) or ask you to revise it.",
  "</plan_mode>",
].join("\n");

/* ───────────────────────── execution (Rust-backed tools) */

export interface ToolResult {
  text: string;
  images?: string[];
  meta?: Record<string, unknown>;
  status: "ok" | "error";
}

interface RustToolOutput {
  text: string;
  images?: string[];
  meta?: Record<string, unknown> | null;
}

const opt = <T>(v: T | undefined | null): T | null => (v === undefined ? null : v);

function streamEventText(e: unknown): string {
  if (typeof e === "string") return e;
  if (!e || typeof e !== "object") return "";
  const o = e as Record<string, unknown>;
  const raw = typeof o.text === "string" ? o.text : typeof o.data === "string" ? o.data : "";
  if (!raw) return "";
  if (o.t === "stderr" || o.stream === "stderr") return raw.startsWith("[stderr]") ? raw : `[stderr] ${raw}`;
  return raw;
}

function canUseCommandStream(call: CallFn): boolean {
  if (isTauri()) return true;
  const h = (call as { handlers?: Record<string, unknown> }).handlers;
  return !!h && typeof h.run_command_stream === "function";
}

/** Runs one Rust-backed local tool. Engine-handled tools (todo_write, propose_plan, create_artifact, ask_user, memory, task) never get here. */
export async function executeLocalTool(
  call: CallFn,
  name: string,
  args: Record<string, unknown>,
  ctx: { root: string; callId: string; allowOutside: boolean; shell?: ShellKind | null; onOutput?: (chunk: string) => void },
): Promise<ToolResult> {
  const base = { root: ctx.root, allowOutside: ctx.allowOutside };
  const wrap = (o: RustToolOutput): ToolResult => ({ text: String(o?.text ?? ""), images: o?.images, meta: o?.meta ?? undefined, status: "ok" });
  switch (name) {
    case "list_directory":
      return wrap(await call<RustToolOutput>("list_directory", { ...base, path: opt(args.path), depth: opt(args.depth) }));
    case "read_file":
      return wrap(
        await call<RustToolOutput>("read_file", {
          ...base,
          path: args.path,
          offset: opt(args.offset),
          limit: opt(args.limit),
          pages: args.pages != null ? String(args.pages) : null,
          maxChars: opt(args.max_chars),
        }),
      );
    case "view_image":
      return wrap(await call<RustToolOutput>("view_image", { ...base, path: args.path }));
    case "file_info":
      return wrap(await call<RustToolOutput>("file_info", { ...base, path: args.path }));
    case "find_files":
      return wrap(await call<RustToolOutput>("find_files", { ...base, pattern: args.pattern, path: opt(args.path) }));
    case "search_text":
      return wrap(
        await call<RustToolOutput>("search_text", {
          ...base,
          pattern: args.pattern,
          path: opt(args.path),
          globFilter: opt(args.glob),
          caseSensitive: opt(args.case_sensitive),
          maxResults: opt(args.max_results),
          context: opt(args.context),
        }),
      );
    case "write_file":
      return wrap(await call<RustToolOutput>("write_file", { ...base, path: args.path, content: String(args.content ?? "") }));
    case "edit_file":
      return wrap(await call<RustToolOutput>("edit_file", { ...base, path: args.path, edits: normalizeEdits(args) }));
    case "delete_path":
      return wrap(await call<RustToolOutput>("delete_path", { ...base, path: args.path }));
    case "move_path":
      return wrap(await call<RustToolOutput>("move_path", { ...base, from: args.from, to: args.to }));
    case "make_directory":
      return wrap(await call<RustToolOutput>("make_directory", { ...base, path: args.path }));
    case "run_command": {
      const cmdArgs = {
        ...base,
        command: String(args.command ?? ""),
        cwd: opt(args.cwd),
        timeoutSeconds: opt(args.timeout_seconds),
        background: opt(args.background),
        id: ctx.callId,
        shell: ctx.shell ?? null,
      };
      if (!args.background && ctx.onOutput && canUseCommandStream(call)) {
        const onOutput = ctx.onOutput;
        const ch = isTauri()
          ? new Channel<CommandStreamEvent>()
          : ({ onmessage: null } as unknown as Channel<CommandStreamEvent>);
        ch.onmessage = (ev: CommandStreamEvent) => {
          const text = streamEventText(ev);
          if (text) onOutput(text);
        };
        try {
          return wrap(await call<RustToolOutput>("run_command_stream", { ...cmdArgs, onEvent: ch }));
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (!/unknown command|not found|no handler/i.test(msg)) throw e;
        }
      }
      return wrap(await call<RustToolOutput>("run_command", cmdArgs));
    }
    case "command_output":
      return wrap(await call<RustToolOutput>("command_output", { id: String(args.id ?? ""), all: opt(args.all) }));
    case "kill_command":
      return wrap(await call<RustToolOutput>("kill_command", { id: String(args.id ?? "") }));
    case "fetch_url":
      return wrap(await call<RustToolOutput>("fetch_url", { url: String(args.url ?? ""), maxChars: opt(args.max_chars), raw: opt(args.raw) }));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export interface EditSpec {
  old_string: string;
  new_string: string;
  replace_all: boolean;
}

/** Accepts the documented `edits` array and the single-edit shape some models send. */
export function normalizeEdits(args: Record<string, unknown>): EditSpec[] {
  const raw: unknown[] = Array.isArray(args.edits)
    ? args.edits
    : args.old_string !== undefined
      ? [{ old_string: args.old_string, new_string: args.new_string, replace_all: args.replace_all }]
      : [];
  return raw.map((e) => {
    const o = (e ?? {}) as Record<string, unknown>;
    return { old_string: String(o.old_string ?? ""), new_string: String(o.new_string ?? ""), replace_all: !!o.replace_all };
  });
}

/** Applies edits like Rust's edit_file (for the approval diff preview). Returns null when an edit wouldn't apply. */
export function applyEdits(text: string, edits: EditSpec[]): string | null {
  let out = text;
  for (const e of edits) {
    if (!e.old_string) return null;
    const first = out.indexOf(e.old_string);
    if (first < 0) return null;
    if (e.replace_all) out = out.split(e.old_string).join(e.new_string);
    else {
      if (out.indexOf(e.old_string, first + e.old_string.length) >= 0) return null;
      out = out.slice(0, first) + e.new_string + out.slice(first + e.old_string.length);
    }
  }
  return out;
}

export function parseTodos(args: Record<string, unknown>): Todo[] {
  const list = Array.isArray(args.todos) ? args.todos : [];
  return list.map((t) => {
    const o = (t ?? {}) as Record<string, unknown>;
    const status = o.status === "in_progress" || o.status === "completed" ? o.status : "pending";
    return { content: String(o.content ?? ""), status };
  });
}
