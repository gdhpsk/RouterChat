// Lifecycle hooks: .routerchat/hooks.json & global hooks for PreToolUse, PostToolUse, TurnEnd.
import type { ShellKind, ToolStatus } from "../core/types";
import type { TurnEndStatus } from "../core/engine";
import { uid } from "../core/format";
import { settings, type Runtime } from "./runtime";

export type HookEvent = "PreToolUse" | "PostToolUse" | "TurnEnd";

export interface HookRule {
  /** optional tool name glob/regex/exact match (e.g. "edit_file", "run_command", "*") */
  matcher?: string;
  /** shell command executed via run_command (context passed via RC_HOOK_EVENT, RC_HOOK_TOOL, RC_HOOK_JSON) */
  command: string;
  /** timeout in seconds (default 15, max 60) */
  timeoutSeconds?: number;
}

export interface HooksConfig {
  PreToolUse?: HookRule[];
  PostToolUse?: HookRule[];
  TurnEnd?: HookRule[];
}

export interface HookContext {
  event: HookEvent;
  convId: string;
  turnId: string;
  workspace: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolStatus?: ToolStatus;
  toolOutput?: string;
  turnStatus?: TurnEndStatus;
}

export interface PreToolHookResult {
  blocked: boolean;
  message?: string;
}

export interface PostToolHookResult {
  feedback?: string;
}

const HOOKS_TTL_MS = 15_000;
const HOOKS_REL_PATH = ".routerchat/hooks.json";
const DEFAULT_TIMEOUT_S = 15;
const MAX_TIMEOUT_S = 60;
const MAX_JSON_BYTES = 8_000;

function isRule(v: unknown): v is HookRule {
  return !!v && typeof v === "object" && typeof (v as HookRule).command === "string" && (v as HookRule).command.trim().length > 0;
}

function normalizeRules(v: unknown): HookRule[] {
  if (!Array.isArray(v)) return [];
  const out: HookRule[] = [];
  for (const item of v) {
    if (!isRule(item)) continue;
    const rule: HookRule = { command: item.command };
    if (typeof item.matcher === "string" && item.matcher.trim()) rule.matcher = item.matcher.trim();
    if (typeof item.timeoutSeconds === "number" && Number.isFinite(item.timeoutSeconds) && item.timeoutSeconds > 0) {
      rule.timeoutSeconds = Math.min(MAX_TIMEOUT_S, Math.max(1, Math.round(item.timeoutSeconds)));
    }
    out.push(rule);
  }
  return out;
}

/** Parses raw JSON (or read_file numbered output) into HooksConfig; fail-open on invalid input. */
export function parseHooksJson(raw: string): HooksConfig {
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Handle numbered read_file output ("<file> (lines ...)\n     1\t{...") if provided
    const lines = trimmed.split(/\r?\n/);
    const bodyLines = lines
      .filter((l, idx) => !(idx === 0 && /\(lines\s+\d+/i.test(l)))
      .map((l) => l.replace(/^\s*\d+(?:\t|:\s?)/, ""));
    try {
      parsed = JSON.parse(bodyLines.join("\n").trim());
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const o = parsed as Record<string, unknown>;
  const cfg: HooksConfig = {};
  const pre = normalizeRules(o.PreToolUse);
  const post = normalizeRules(o.PostToolUse);
  const end = normalizeRules(o.TurnEnd);
  if (pre.length) cfg.PreToolUse = pre;
  if (post.length) cfg.PostToolUse = post;
  if (end.length) cfg.TurnEnd = end;
  return cfg;
}

function parentDir(p: string): string {
  return p.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
}

async function readHooksFile(rt: Runtime, root: string, relPath: string): Promise<HooksConfig> {
  try {
    const res = await rt.call<{ kind?: string; text?: string | null }>("file_preview", {
      root,
      path: relPath,
      maxBytes: 64 * 1024,
      pages: null,
    });
    if (res && typeof res.text === "string" && res.text.trim()) {
      return parseHooksJson(res.text);
    }
  } catch {
    /* file missing or unavailable: fail-open */
  }
  return {};
}

async function loadGlobalHooks(rt: Runtime): Promise<HooksConfig> {
  const hit = rt.globalHooks;
  if (hit && rt.now() - hit.at < HOOKS_TTL_MS) return hit.config;
  let config: HooksConfig = {};
  try {
    const info = await rt.call<{ configDir?: string; config_dir?: string; dataDir?: string; data_dir?: string }>("app_info");
    const base = info?.configDir ?? info?.config_dir ?? info?.dataDir ?? info?.data_dir;
    if (base) {
      const dir = `${parentDir(base)}\\RouterChat`;
      config = await readHooksFile(rt, dir, "hooks.json");
    }
  } catch {
    /* not in desktop app or no global hooks */
  }
  rt.globalHooks = { config, at: rt.now() };
  return config;
}

async function loadWorkspaceHooks(rt: Runtime, root: string): Promise<HooksConfig> {
  const key = root.toLowerCase();
  const hit = rt.hooks.get(key);
  if (hit && rt.now() - hit.at < HOOKS_TTL_MS) return hit.config;
  const config = await readHooksFile(rt, root, HOOKS_REL_PATH);
  rt.hooks.set(key, { config, at: rt.now() });
  return config;
}

function mergeConfigs(a: HooksConfig, b: HooksConfig): HooksConfig {
  const PreToolUse = [...(a.PreToolUse ?? []), ...(b.PreToolUse ?? [])];
  const PostToolUse = [...(a.PostToolUse ?? []), ...(b.PostToolUse ?? [])];
  const TurnEnd = [...(a.TurnEnd ?? []), ...(b.TurnEnd ?? [])];
  return {
    ...(PreToolUse.length ? { PreToolUse } : {}),
    ...(PostToolUse.length ? { PostToolUse } : {}),
    ...(TurnEnd.length ? { TurnEnd } : {}),
  };
}

/** Loads and merges global + workspace hooks for `root` (15s TTL cache per root). */
export async function loadHooks(rt: Runtime, root: string): Promise<HooksConfig> {
  if (settings().hooksEnabled === false) return {};
  const [globalCfg, wsCfg] = await Promise.all([loadGlobalHooks(rt), loadWorkspaceHooks(rt, root)]);
  return mergeConfigs(globalCfg, wsCfg);
}

/** Invalidates the cached hooks config for a workspace root. */
export function invalidateHooks(rt: Runtime, root: string): void {
  rt.hooks.delete(root.toLowerCase());
}

/** True when a path refers to `.routerchat/hooks.json`. */
export function isHooksFilePath(path: string): boolean {
  const norm = path.replace(/\\/g, "/").toLowerCase();
  return norm === HOOKS_REL_PATH || norm.endsWith(`/${HOOKS_REL_PATH}`);
}

/** Matches a tool name against a HookRule matcher (exact, glob `*`/`?`, pipe alternation `a|b`, or `/regex/`). */
export function matchesHook(matcher: string | undefined, toolName?: string): boolean {
  const m = matcher?.trim();
  if (!m || m === "*") return true;
  if (!toolName) return false;
  if (m.startsWith("/") && m.lastIndexOf("/") > 0) {
    const last = m.lastIndexOf("/");
    const pattern = m.slice(1, last);
    const flags = m.slice(last + 1);
    try {
      return new RegExp(pattern, flags).test(toolName);
    } catch {
      return false;
    }
  }
  if (m.includes("*") || m.includes("?")) {
    const re = "^" + m.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$";
    try {
      return new RegExp(re).test(toolName);
    } catch {
      return false;
    }
  }
  if (m.includes("|")) {
    return m.split("|").some((part) => part.trim() === toolName);
  }
  return m === toolName;
}

function escPs(s: string): string {
  return s.replace(/'/g, "''");
}

function escPosix(s: string): string {
  return s.replace(/'/g, "'\\''");
}

function escCmd(s: string): string {
  return s.replace(/["\r\n]/g, " ");
}

function buildHookJson(ctx: HookContext): string {
  const payload: Record<string, unknown> = {
    event: ctx.event,
    convId: ctx.convId,
    turnId: ctx.turnId,
    workspace: ctx.workspace,
  };
  if (ctx.toolName) payload.toolName = ctx.toolName;
  if (ctx.toolArgs) payload.toolArgs = ctx.toolArgs;
  if (ctx.toolStatus) payload.toolStatus = ctx.toolStatus;
  if (ctx.toolOutput) payload.toolOutput = ctx.toolOutput.slice(0, 4000);
  if (ctx.turnStatus) payload.turnStatus = ctx.turnStatus;
  let json = JSON.stringify(payload);
  if (json.length > MAX_JSON_BYTES) {
    delete payload.toolOutput;
    delete payload.toolArgs;
    json = JSON.stringify(payload).slice(0, MAX_JSON_BYTES);
  }
  return json;
}

function wrapCommandWithEnv(command: string, ctx: HookContext, shell: ShellKind | undefined): string {
  const json = buildHookJson(ctx);
  const tool = ctx.toolName ?? "";
  if (shell === "git-bash" || shell === "wsl") {
    return `RC_HOOK_EVENT='${escPosix(ctx.event)}' RC_HOOK_TOOL='${escPosix(tool)}' RC_HOOK_JSON='${escPosix(json)}' ${command}`;
  }
  if (shell === "cmd") {
    return `set "RC_HOOK_EVENT=${escCmd(ctx.event)}" & set "RC_HOOK_TOOL=${escCmd(tool)}" & set "RC_HOOK_JSON=${escCmd(json)}" & ${command}`;
  }
  // PowerShell / pwsh (default on Windows)
  return `$env:RC_HOOK_EVENT='${escPs(ctx.event)}'; $env:RC_HOOK_TOOL='${escPs(tool)}'; $env:RC_HOOK_JSON='${escPs(json)}'; ${command}`;
}

interface RawCmdOutput {
  text?: string;
  meta?: Record<string, unknown> | null;
}

function extractCommandBody(rawText: string | undefined): string {
  if (!rawText) return "";
  let s = rawText;
  // Strip Rust procs.rs header: "$ <command>\n(cwd: ...; exit code ...; 0.1s)\n<body>"
  if (s.startsWith("$ ")) {
    const firstNl = s.indexOf("\n");
    if (firstNl >= 0) {
      const rest = s.slice(firstNl + 1);
      if (rest.startsWith("(")) {
        const secondNl = rest.indexOf("\n");
        s = secondNl >= 0 ? rest.slice(secondNl + 1) : "";
      }
    }
  }
  const trimmed = s.trim();
  return trimmed === "(no output)" ? "" : trimmed;
}

async function execHookRule(rt: Runtime, rule: HookRule, ctx: HookContext): Promise<{ exitCode: number; output: string }> {
  const shell = settings().shell;
  const timeoutSeconds = Math.min(MAX_TIMEOUT_S, Math.max(1, rule.timeoutSeconds ?? DEFAULT_TIMEOUT_S));
  const fullCmd = wrapCommandWithEnv(rule.command, ctx, shell);
  try {
    const res = await rt.call<RawCmdOutput>("run_command", {
      root: ctx.workspace,
      command: fullCmd,
      cwd: null,
      timeoutSeconds,
      background: false,
      id: `hook-${uid()}`,
      allowOutside: false,
      shell: shell ?? null,
    });
    const meta = (res?.meta ?? {}) as Record<string, unknown>;
    const rawCode = meta.exit_code ?? meta.exitCode;
    const exitCode = typeof rawCode === "number" ? rawCode : 0;
    const output = extractCommandBody(res?.text);
    return { exitCode, output };
  } catch {
    // Fail-open if the hook runner itself cannot start
    return { exitCode: 0, output: "" };
  }
}

/** Runs PreToolUse hooks. A hook exiting with code 2 (or non-zero with output) blocks the tool call. */
export async function runPreToolHooks(rt: Runtime, ctx: Omit<HookContext, "event">): Promise<PreToolHookResult> {
  if (settings().hooksEnabled === false || !ctx.workspace) return { blocked: false };
  const cfg = await loadHooks(rt, ctx.workspace);
  const rules = (cfg.PreToolUse ?? []).filter((r) => matchesHook(r.matcher, ctx.toolName));
  if (!rules.length) return { blocked: false };
  const fullCtx: HookContext = { ...ctx, event: "PreToolUse" };
  for (const rule of rules) {
    const { exitCode, output } = await execHookRule(rt, rule, fullCtx);
    if (exitCode === 2 || (exitCode !== 0 && output.length > 0)) {
      return { blocked: true, message: output || `Blocked by PreToolUse hook (exit code ${exitCode}).` };
    }
  }
  return { blocked: false };
}

/** Runs PostToolUse hooks after a successful tool call and collects feedback for the model. */
export async function runPostToolHooks(rt: Runtime, ctx: Omit<HookContext, "event">): Promise<PostToolHookResult> {
  if (settings().hooksEnabled === false || !ctx.workspace) return {};
  const cfg = await loadHooks(rt, ctx.workspace);
  const rules = (cfg.PostToolUse ?? []).filter((r) => matchesHook(r.matcher, ctx.toolName));
  if (!rules.length) return {};
  const fullCtx: HookContext = { ...ctx, event: "PostToolUse" };
  const parts: string[] = [];
  for (const rule of rules) {
    const { exitCode, output } = await execHookRule(rt, rule, fullCtx);
    if (output.length > 0) parts.push(output);
    else if (exitCode !== 0) parts.push(`Hook exited with code ${exitCode}`);
  }
  return parts.length ? { feedback: parts.join("\n") } : {};
}

/** Runs TurnEnd hooks best-effort after a turn finishes with status "ok". Never throws. */
export async function runTurnEndHooks(rt: Runtime, ctx: Omit<HookContext, "event">): Promise<void> {
  if (settings().hooksEnabled === false || !ctx.workspace) return;
  try {
    const cfg = await loadHooks(rt, ctx.workspace);
    const rules = cfg.TurnEnd ?? [];
    if (!rules.length) return;
    const fullCtx: HookContext = { ...ctx, event: "TurnEnd" };
    for (const rule of rules) {
      await execHookRule(rt, rule, fullCtx);
    }
  } catch {
    /* TurnEnd hooks are best-effort */
  }
}
