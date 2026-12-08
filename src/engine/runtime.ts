// Engine runtime (P08): the injectable dependencies and the per-engine mutable state every engine module shares.
// Plain TypeScript (no JSX, no hooks; §0.1 rule 10).
import type { Conversation, Decision, Settings } from "../core/types";
import type { EngineEvent } from "../core/engine";
import type { EngineApi } from "../core/engine";
import type { ProvidersApi } from "../providers/types";
import type { Budget } from "./budget";
import type { McpManager } from "./tools/mcp";
import type { ComputerWindow } from "./tools/computer";
import type { DoomState } from "./contextGuard";
import { convStore, settingsStore } from "../state/stores";

export type CallFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** One in-flight turn (or compaction) of a conversation. */
export interface ActiveRun {
  convId: string;
  turnId: string;
  ctrl: AbortController;
  startedAt: number;
  /** resolves with the end status once the run is fully finished */
  done: Promise<string>;
  finish(status: string): void;
  /** run_command ids started by this run (killed on stop) */
  commands: Set<string>;
  /** per-tool-call abort controllers (used by killTool to stop individual subagents / calls) */
  callCtrls?: Map<string, AbortController>;
  /** "turn" for model turns, "compact" for compaction */
  kind: "turn" | "compact";
  /** one-off model override for this turn */
  model?: string;
  /** an artifact was auto-opened in this turn */
  openedArtifact?: boolean;
  /** the computer tool ran in this turn (screenshot retention) */
  usedComputer?: boolean;
  /** rolling doom-loop detector state for this turn */
  doom?: DoomState;
  /** normalized file paths read via read_file in this turn */
  readFiles?: Set<string>;
  /** step index of the last inline auto-compaction (cooldown guard) */
  lastAutoCompactStep?: number;
}

export interface PendingDecision {
  convId: string;
  resolve(d: Decision | "cancelled", by: string): void;
}

export interface PendingQuestionResolver {
  convId: string;
  resolve(answers: Record<string, string | string[]> | null, by: string): void;
}

export interface HooksCacheEntry {
  config: import("./hooks").HooksConfig;
  at: number;
}

export interface Runtime {
  call: CallFn;
  providers: ProvidersApi;
  now: () => number;
  emit(e: EngineEvent): void;
  runs: Map<string, ActiveRun>;
  pending: Map<string, PendingDecision>;
  pendingQuestions: Map<string, PendingQuestionResolver>;
  /** conversations whose connector wait was skipped by the user */
  skipConnectors: Set<string>;
  /** connector-wait wakeups per conversation */
  connectorWaiters: Map<string, () => void>;
  /** cache: workspace root (lower case) → { text, at } of AGENTS.md & co */
  instructions: Map<string, { text: string | null; at: number }>;
  /** cache: workspace root (lower case) → { config, at } of .routerchat/hooks.json */
  hooks: Map<string, HooksCacheEntry>;
  /** cache for global hooks.json */
  globalHooks: HooksCacheEntry | null;
  env: { value: EnvInfo | null; loaded: boolean };
  budget: Budget;
  mcp: McpManager;
  win: ComputerWindow;
  /** the public API (set right after creation; used by queue, slash commands and plan actions) */
  api: EngineApi;
  disposed: boolean;
}

export interface EnvInfo {
  os: string;
  arch: string;
  shell: string;
  path_sep: string;
}

export function settings(): Settings {
  return settingsStore.get();
}

export function getConv(id: string): Conversation | undefined {
  return convStore.get().byId[id];
}

export function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object" && "message" in e && typeof (e as { message: unknown }).message === "string") return (e as { message: string }).message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export function isAbort(e: unknown): boolean {
  return !!e && typeof e === "object" && (e as { name?: string }).name === "AbortError";
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Case-insensitive, slash-agnostic path equality (Windows first, §0.1 rule 7). */
export function samePath(a?: string | null, b?: string | null): boolean {
  const n = (p?: string | null) => (p ?? "").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  return n(a) === n(b);
}

/** Join a workspace root and a relative path with the root's separator. */
export function joinPath(root: string, rel: string): string {
  const sep = root.includes("/") && !root.includes("\\") ? "/" : "\\";
  return root.replace(/[\\/]+$/, "") + sep + rel.replace(/^[\\/]+/, "").replace(/[\\/]/g, sep);
}
