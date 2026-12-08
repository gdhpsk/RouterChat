import type {
  Attachment, ChatMessage, Conversation, Decision, MessageVia, ModelRef, PendingApproval, PendingQuestion, Role, StreamDelta, ToolStatus,
} from "./types";
import type { ProvidersApi } from "../providers/types";

export interface SendInput {
  text: string;
  attachments?: Attachment[];
  /** default "user"; "assistant"/"system" insert without generating; "tool" answers a custom tool call */
  role?: Role;
  toolCallId?: string;
  via?: MessageVia;
  /** one-off model override for this turn */
  model?: ModelRef;
}

export type EngineErrorCode = "busy" | "no_key" | "no_model" | "not_found" | "budget" | "invalid" | "unavailable";

export class EngineError extends Error {
  constructor(public code: EngineErrorCode, message: string) {
    super(message);
    this.name = "EngineError";
  }
}

export type TurnEndStatus = "ok" | "error" | "stopped" | "paused";

export type EngineEvent =
  | { type: "turn:start"; convId: string; turnId: string }
  | { type: "turn:end"; convId: string; turnId: string; status: TurnEndStatus; error?: string; durationMs: number }
  | { type: "message:new"; convId: string; msgId: string; role: Role }
  | { type: "message:done"; convId: string; msgId: string }
  | { type: "delta"; convId: string; msgId: string; delta: StreamDelta; offsets: { content: number; reasoning: number } }
  | { type: "approval:add"; approval: PendingApproval }
  | { type: "approval:remove"; convId: string; callId: string; outcome: Decision | "cancelled"; by: string }
  | { type: "question:add"; question: PendingQuestion }
  | { type: "question:remove"; callId: string; convId: string; cancelled: boolean }
  | { type: "tool:start"; convId: string; callId: string; toolName: string }
  | { type: "tool:output"; convId: string; callId: string; text: string }
  | { type: "tool:end"; convId: string; callId: string; toolName: string; status: ToolStatus }
  | { type: "files:changed"; convId: string; turnId: string; root: string; paths: string[] }
  | { type: "queue:changed"; convId: string }
  | { type: "notice"; convId?: string; level: "info" | "warn" | "error"; text: string };

/** One part of the assembled system prompt, in send order (§3.4 "System prompt order"). */
export interface ContextPart {
  source: "agent" | "tools" | "agents-md" | "workspace" | "computer" | "mcp" | "project" | "knowledge" | "memory" | "assistant" | "conversation" | "plan" | "global";
  label: string;
  tokens: number;
  /** where the user edits it; null = built in */
  editTarget:
    | { kind: "settings"; section: "agent" | "chat-defaults"; anchor?: string }
    | { kind: "workspace"; path: string }
    | { kind: "project"; projectId: string }
    | { kind: "assistant"; assistantId: string }
    | { kind: "file"; path: string }
    | { kind: "library"; tab: "memory" }
    | { kind: "conversation" }
    | null;
  /** first 400 chars for previews */
  preview: string;
}

export interface ContextBreakdown {
  parts: ContextPart[];
  toolsTokens: number;
  messagesTokens: number;
  totalTokens: number;
  /** model context length, if known */
  contextLength?: number;
}

export type SendResult = { messageId: string; queued?: false } | { queued: true; queuedId: string };

/** Injection points for tests; P99 passes { providers }. */
export interface EngineDeps {
  providers: ProvidersApi;
  /** defaults to src/core/tauri.ts call */
  call?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  now?: () => number;
}

export interface PreviewRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  dropped: { key: string; reason: string }[];
  providerId: string;
  dialect: string;
}

export interface EngineApi {
  /** Append a message and (for user/tool roles) run a turn. While a run is active: whenBusy "reject" (default) → EngineError("busy");
   *  "queue" → queued (sent after the turn ends ok); "interrupt" → stop the run, then send. */
  send(convId: string, input: SendInput, opts?: { whenBusy?: "reject" | "queue" | "interrupt" }): Promise<SendResult>;
  cancelQueued(convId: string, queuedId: string): void;
  /** Run a turn from the current leaf without adding a message ("Continue", generate from history). */
  continue(convId: string): Promise<void>;
  regenerate(convId: string, messageId: string, opts?: { model?: ModelRef }): Promise<void>;
  editMessage(convId: string, messageId: string, text: string, resend: boolean): Promise<void>;
  stop(convId: string): void;
  /** false when the call is no longer pending */
  decide(callId: string, decision: Decision, by?: string): boolean;
  /** submit answers (or null to cancel/skip) for a pending ask_user question */
  answerQuestion(callId: string, answers: Record<string, string | string[]> | null, by?: string): void;
  /** run 2–4 distinct models in parallel on one prompt under a shared compareGroup */
  compare(convId: string, input: SendInput, models: ModelRef[]): Promise<{ messageId: string; compareGroup: string }>;
  killTool(convId: string, callId: string): void;
  undoChange(convId: string, toolMsgId: string): Promise<void>;
  undoTurn(convId: string, turnId: string): Promise<{ reverted: number; failed: string[] }>;
  rewind(convId: string, messageId: string, what: "code" | "chat" | "both"): Promise<{ reverted: number; failed: string[] }>;
  compact(convId: string, focus?: string): Promise<void>;
  approvePlan(convId: string, mode: "ask" | "auto-edit", comments?: string): Promise<void>;
  revisePlan(convId: string, feedback: string): Promise<void>;
  previewRequest(convId: string): Promise<PreviewRequest>;
  /** system prompt parts by source, tools and messages, with token estimates (Info ▸ Context, Tune inherited list) */
  contextBreakdown(convId: string): Promise<ContextBreakdown>;
  /** stop waiting for MCP servers that are still connecting and start the turn without them */
  skipConnectorWait(convId: string): void;
  /** Run "/name args" against convId (not the desktop's active conversation). Returns false if the text is not a known slash
   *  command. Implemented as runCommand(def.id, arg, { activeConvId: convId, source }); remote source runs only remoteSafe commands. */
  runSlash(convId: string, text: string, source?: "desktop" | "remote"): Promise<boolean>;
  /** Quick ask (P07): creates a non-activated Chat conversation and sends. */
  ask(text: string, opts?: { model?: ModelRef; via?: MessageVia }): Promise<{ convId: string; messageId: string }>;
  mcp: {
    reconnect(serverId: string): void;
    logs(serverId: string): Promise<string>;
  };
  isRunning(convId: string): boolean;
  on(listener: (e: EngineEvent) => void): () => void;
}

let current: EngineApi | null = null;
export function setEngine(e: EngineApi): void {
  current = e;
}
export function hasEngine(): boolean {
  return current !== null;
}
export function engine(): EngineApi {
  if (!current) throw new Error("RouterChat engine is not initialised");
  return current;
}
/** Convenience for components: conversation objects are re-exported for typing callers. */
export type { Conversation, ChatMessage };
