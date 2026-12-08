// Agent harness guards: non-destructive micro-compaction, auto-compaction thresholds,
// doom-loop detection, oversized output spilling, and stale-edit recovery hints.
import type { ChatMessage, ToolStatus } from "../core/types";
import { isMcpTool } from "../core/toolinfo";
import { estimateTokens } from "../search/index";
import type { CallFn } from "./runtime";

/* ═════════════════════════ constants */

export const MICRO_COMPACT_RATIO = 0.75;
export const MICRO_COMPACT_KEEP_RECENT = 6;
export const MICRO_COMPACT_MIN_CHARS = 1_500;
export const MICRO_COMPACT_HEAD_CHARS = 400;
export const MICRO_COMPACT_TAIL_CHARS = 300;

export const AUTO_COMPACT_RATIO = 0.88;
export const AUTO_COMPACT_COOLDOWN_STEPS = 5;

export const SPILL_MAX_CHARS = 48_000;
export const SPILL_HEAD_CHARS = 20_000;
export const SPILL_TAIL_CHARS = 12_000;

export const DOOM_FAIL_THRESHOLD = 3;
export const DOOM_REPEAT_THRESHOLD = 4;
export const DOOM_REPEATS_AFTER_NUDGE = 2;
export const DOOM_HISTORY_LIMIT = 24;
export const DOOM_PAUSE_ERROR = "Paused: agent repeated the same action without progress.";

const IMAGE_TOKENS = 800;

/* ═════════════════════════ micro-compaction (non-destructive) */

export function estimateMessageTokens(m: ChatMessage): number {
  if (m.notice || m.pending) return 0;
  let n = estimateTokens(m.content ?? "") + 4;
  for (const tc of m.toolCalls ?? []) n += estimateTokens(tc.function.name) + estimateTokens(tc.function.arguments);
  for (const a of m.attachments ?? []) n += a.text ? estimateTokens(a.text) : a.kind === "image" ? IMAGE_TOKENS : estimateTokens(a.name) + 50;
  n += (m.images?.length ?? 0) * IMAGE_TOKENS + (m.toolImages?.length ?? 0) * IMAGE_TOKENS;
  return n;
}

export interface PruneToolResultsOpts {
  contextLength?: number;
  thresholdRatio?: number;
  keepRecent?: number;
  minChars?: number;
  headChars?: number;
  tailChars?: number;
}

/**
 * Non-destructively trims bulky older `role === "tool"` messages when estimated message tokens exceed
 * 75% of `contextLength` (only when `contextLength` is known). Never mutates the input messages.
 */
export function pruneOldToolResults(msgs: ChatMessage[], opts: PruneToolResultsOpts = {}): ChatMessage[] {
  const ctxLen = opts.contextLength;
  if (ctxLen === undefined || !Number.isFinite(ctxLen) || ctxLen <= 0) return msgs;

  const thresholdRatio = opts.thresholdRatio ?? MICRO_COMPACT_RATIO;
  const totalTokens = msgs.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  if (totalTokens <= ctxLen * thresholdRatio) return msgs;

  const keepRecent = Math.max(0, opts.keepRecent ?? MICRO_COMPACT_KEEP_RECENT);
  const minChars = opts.minChars ?? MICRO_COMPACT_MIN_CHARS;
  const headChars = opts.headChars ?? MICRO_COMPACT_HEAD_CHARS;
  const tailChars = opts.tailChars ?? MICRO_COMPACT_TAIL_CHARS;

  const toolIndices: number[] = [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role === "tool") toolIndices.push(i);
  }
  if (toolIndices.length <= keepRecent) return msgs;

  const protectedIndices = new Set(keepRecent > 0 ? toolIndices.slice(-keepRecent) : []);
  let changed = false;
  const out = msgs.map((m, idx) => {
    if (m.role !== "tool" || protectedIndices.has(idx)) return m;
    const text = m.content ?? "";
    if (text.length <= minChars || text.length <= headChars + tailChars) return m;
    changed = true;
    const omitted = text.length - headChars - tailChars;
    const head = text.slice(0, headChars);
    const tail = text.slice(text.length - tailChars);
    return {
      ...m,
      content: `${head}\n… [omitted ${omitted} chars from earlier tool output; re-read if needed] …\n${tail}`,
    };
  });
  return changed ? out : msgs;
}

/* ═════════════════════════ auto-compaction policy */

export function shouldAutoCompact(promptTokens: number | undefined, contextLength: number | undefined, ratio = AUTO_COMPACT_RATIO): boolean {
  if (contextLength === undefined || !Number.isFinite(contextLength) || contextLength <= 0) return false;
  if (promptTokens === undefined || !Number.isFinite(promptTokens) || promptTokens <= 0) return false;
  return promptTokens >= contextLength * ratio;
}

export function canAutoCompact(step: number, lastAutoCompactStep: number | undefined, cooldownSteps = AUTO_COMPACT_COOLDOWN_STEPS): boolean {
  if (lastAutoCompactStep === undefined) return true;
  return step - lastAutoCompactStep >= cooldownSteps;
}

/* ═════════════════════════ doom-loop / stuck-agent detector */

export interface ToolCallRecord {
  toolName: string;
  callKey: string;
  signature: string;
  status: ToolStatus;
}

export interface DoomState {
  history: ToolCallRecord[];
  nudgedKey?: string;
  nudgedWasError?: boolean;
  repeatsAfterNudge: number;
}

export type DoomAction =
  | { kind: "none" }
  | { kind: "nudge"; count: number; message: string }
  | { kind: "pause"; count: number; error: string };

export function createDoomState(): DoomState {
  return { history: [], repeatsAfterNudge: 0 };
}

/** Deterministic JSON stringification with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function toolCallSignature(toolName: string, args: unknown, status: ToolStatus): { callKey: string; signature: string } {
  const canonicalArgs = typeof args === "string" ? args.trim() : canonicalJson(args);
  const callKey = `${toolName}:${canonicalArgs}`;
  return { callKey, signature: `${callKey}:${status}` };
}

function isFailureStatus(status: ToolStatus): boolean {
  return status === "error" || status === "denied";
}

/**
 * Records a completed tool call and detects stuck loops:
 * - Same tool+args failing 3 times consecutively, OR
 * - Same tool+args called 4 times consecutively without intervening progress.
 * First trigger appends a harness guidance nudge; 2 more repeats after the nudge pauses the turn.
 */
export function recordDoomCall(state: DoomState, input: { toolName: string; args: unknown; status: ToolStatus }): DoomAction {
  const { toolName, args, status } = input;
  if (status === "cancelled" || status === "running") return { kind: "none" };

  const { callKey, signature } = toolCallSignature(toolName, args, status);
  state.history.push({ toolName, callKey, signature, status });
  if (state.history.length > DOOM_HISTORY_LIMIT) {
    state.history.splice(0, state.history.length - DOOM_HISTORY_LIMIT);
  }

  let consecutiveIdentical = 0;
  for (let i = state.history.length - 1; i >= 0; i--) {
    if (state.history[i].callKey !== callKey) break;
    consecutiveIdentical++;
  }

  let consecutiveFails = 0;
  if (isFailureStatus(status)) {
    for (let i = state.history.length - 1; i >= 0; i--) {
      const h = state.history[i];
      if (h.callKey !== callKey || !isFailureStatus(h.status)) break;
      consecutiveFails++;
    }
  }

  // Already nudged for this callKey: check whether the agent kept repeating or changed course
  if (state.nudgedKey !== undefined) {
    if (state.nudgedKey !== callKey) {
      state.nudgedKey = undefined;
      state.nudgedWasError = undefined;
      state.repeatsAfterNudge = 0;
    } else if (state.nudgedWasError && !isFailureStatus(status)) {
      // Previously failing call succeeded: progress achieved
      state.nudgedKey = undefined;
      state.nudgedWasError = undefined;
      state.repeatsAfterNudge = 0;
    } else {
      state.repeatsAfterNudge++;
      if (state.repeatsAfterNudge >= DOOM_REPEATS_AFTER_NUDGE) {
        return { kind: "pause", count: consecutiveIdentical, error: DOOM_PAUSE_ERROR };
      }
      return { kind: "none" };
    }
  }

  const failedLoop = consecutiveFails >= DOOM_FAIL_THRESHOLD;
  const repeatLoop = consecutiveIdentical >= DOOM_REPEAT_THRESHOLD;
  if (failedLoop || repeatLoop) {
    const count = failedLoop ? consecutiveFails : consecutiveIdentical;
    state.nudgedKey = callKey;
    state.nudgedWasError = failedLoop;
    state.repeatsAfterNudge = 0;
    const reason = failedLoop
      ? `failed ${count} times consecutively with the same arguments`
      : `was called ${count} times consecutively with identical arguments without making progress`;
    return {
      kind: "nudge",
      count,
      message: `\n\n[Harness notice: \`${toolName}\` ${reason}. Do not repeat the same call again — inspect the error or output carefully, change your approach, or ask the user for clarification.]`,
    };
  }

  return { kind: "none" };
}

/* ═════════════════════════ spill oversized tool outputs */

export function shouldSpillOutput(toolName: string, text: string): boolean {
  return (toolName === "run_command" || isMcpTool(toolName)) && text.length > SPILL_MAX_CHARS;
}

/**
 * When `run_command` or an MCP tool returns > 48,000 chars, best-effort saves the full output via
 * `desktop_write_temp` and returns a head (20,000) + banner + tail (12,000) preview.
 */
export async function spillOversizedOutput(
  call: CallFn,
  opts: { toolName: string; callId: string; text: string },
): Promise<{ text: string; spilled: boolean; savedPath?: string }> {
  const { toolName, callId, text } = opts;
  if (!shouldSpillOutput(toolName, text)) return { text, spilled: false };

  const safeId = callId.replace(/[^a-zA-Z0-9._-]+/g, "_") || "output";
  const fileName = `tool-output-${safeId}.txt`;
  let savedPath: string | undefined;
  try {
    const res = await call<string>("desktop_write_temp", { name: fileName, content: text });
    if (typeof res === "string" && res.trim()) savedPath = res.trim();
  } catch {
    /* desktop_write_temp unavailable or failed; still truncate safely */
  }

  const omitted = text.length - SPILL_HEAD_CHARS - SPILL_TAIL_CHARS;
  const head = text.slice(0, SPILL_HEAD_CHARS);
  const tail = text.slice(text.length - SPILL_TAIL_CHARS);
  const locationHint = savedPath
    ? ` Full output saved to: ${savedPath} — inspect it with read_file or search_text.`
    : "";
  const banner = `\n\n… [output truncated: ${omitted} characters omitted (${text.length} total).${locationHint}] …\n\n`;
  return { text: `${head}${banner}${tail}`, spilled: true, savedPath };
}

/* ═════════════════════════ read tracking & stale-edit hint */

export function normalizeFileKey(filePath: string, root?: string): string {
  let n = filePath.trim().replace(/\\/g, "/");
  if (root) {
    const r = root.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (r && n.toLowerCase().startsWith(`${r}/`.toLowerCase())) n = n.slice(r.length + 1);
  }
  return n.replace(/^\.\//, "").toLowerCase();
}

export function staleEditHint(filePath: string | undefined, wasRead: boolean): string {
  const target = filePath?.trim() ? `\`${filePath.trim()}\`` : "this file";
  if (!wasRead) {
    return `\n\n[Hint: ${target} has not been read in this turn yet. Call \`read_file\` first to inspect its current contents and exact indentation before retrying \`edit_file\`.]`;
  }
  return `\n\n[Hint: \`edit_file\` could not apply to ${target} — the file may have changed or your snippet may differ in whitespace/indentation. Re-read ${target} with \`read_file\` and check exact indentation before retrying.]`;
}
