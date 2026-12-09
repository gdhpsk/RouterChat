// Remote protocol v1 (normative TS types): remote-control.md §9 with the SPEC §4.9 deltas.
// The phone client (src-tauri/remote/index.src.html) mirrors these shapes; Rust (src-tauri/src/remote) only
// inspects `id`/`type`. Field names are camelCase, times are epoch milliseconds.
import type { AgentMode, QuestionItem, ToolStatus, Todo } from "../core/types";

/* ───────────────────────── envelope */

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "read_only"
  | "not_found"
  | "busy"
  | "conflict"
  | "rate_limited"
  | "too_large"
  | "desktop_unavailable"
  | "timeout"
  | "resync"
  | "internal";

export interface RemoteError {
  code: ErrorCode;
  message: string;
  retryAfterMs?: number;
}

export interface RemoteCaps {
  allowAlways: boolean;
  allowEscalation: boolean;
  readOnlyCanStop: boolean;
}

/** Thrown by validators and handlers; the bridge turns it into `remote_reply(ok:false, error)`. */
export class RemoteFault extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RemoteFault";
  }
}

/* ───────────────────────── shared data types (§9.2 + §4.9) */

export type ConvStatusText = "idle" | "running" | "needs-you" | "unread" | "error";

export interface ConvSummary {
  id: string;
  title: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  archived?: boolean;
  mode: "chat" | "workspace";
  workspace?: { path: string; name: string };
  agentMode?: AgentMode;
  tools: { web: boolean; computer: boolean; connectors: number };
  messageCount: number;
  running: boolean;
  pendingApprovals: number;
  status: ConvStatusText;
  /** ≤ 140 chars of the last user/assistant text */
  preview: string;
  cost: number;
  projectName?: string;
  assistant?: { name: string; emoji: string };
}

export interface ConvDetail extends ConvSummary {
  hasSystemPrompt: boolean;
  todos: Todo[];
  alwaysAllow: string[];
  plan?: { markdown: string; status: string };
}

export interface RToolCall {
  id: string;
  name: string;
  arguments: string;
  truncated?: boolean;
}

export interface RAttachment {
  kind: "image" | "pdf" | "audio" | "video" | "text";
  name: string;
  size: number;
  /** "/api/blob/{conv}/{msg}/att/{i}" */
  blob?: string;
  /** first 2 KB of a text attachment */
  preview?: string;
}

export interface RMessage {
  id: string;
  rev: number;
  role: "system" | "user" | "assistant" | "tool";
  createdAt: number;
  parentId: string | null;
  turnId?: string;
  siblings?: { index: number; count: number };
  content: string;
  reasoning?: string;
  truncated?: boolean;
  pending?: boolean;
  error?: string;
  toolCalls?: RToolCall[];
  toolCallId?: string;
  toolName?: string;
  toolStatus?: ToolStatus;
  toolDurationMs?: number;
  toolMeta?: { path?: string; from?: string; to?: string; created?: boolean };
  undone?: boolean;
  summary?: boolean;
  notice?: boolean;
  attachments?: RAttachment[];
  /** "/api/blob/{conv}/{msg}/img/{i}" */
  images?: string[];
  /** "/api/blob/{conv}/{msg}/tool/{i}" */
  toolImages?: string[];
  annotations?: { url: string; title?: string }[];
  stats?: {
    model?: string;
    provider?: string;
    promptTokens?: number;
    completionTokens?: number;
    reasoningTokens?: number;
    cost?: number;
    durationMs?: number;
    ttftMs?: number;
    finishReason?: string;
  };
  via?: { deviceId: string; deviceName: string };
}

export interface ApprovalInfo {
  callId: string;
  convId: string;
  convTitle: string;
  toolName: string;
  /** "Run command: npm test" */
  title: string;
  reason: string;
  risk: string;
  outside: string[];
  /** raw JSON, ≤ 16 KB */
  args: string;
  argsTruncated?: boolean;
  canAlways: boolean;
  createdAt: number;
}

export interface QuestionInfo {
  callId: string;
  convId: string;
  convTitle: string;
  questions: QuestionItem[];
  createdAt: number;
}

export interface PublicSettings {
  /** default model for new Chat-mode conversations */
  defaultModel: string;
  defaultModels: { chat: string; workspace: string };
  favorites: string[];
  defaultAgentMode: AgentMode;
  theme: "dark" | "light";
  sendOnEnter: boolean;
  maxAgentSteps: number;
  agentModes: { id: AgentMode; label: string; hint: string }[];
  assistants: { id: string; name: string; emoji: string }[];
  workspaces: { path: string; name: string }[];
}

export interface ModelLite {
  /** ModelRef */
  id: string;
  name: string;
  contextLength?: number;
  /** USD per token, as a decimal string */
  promptPrice?: string;
  completionPrice?: string;
  vision: boolean;
  tools: boolean;
  reasoning: boolean;
}

export interface UploadAttachment {
  kind: "image" | "pdf" | "audio" | "text";
  name: string;
  mime: string;
  dataUrl?: string;
  text?: string;
}

/** as list_dir_entries (snake_case is the v0.3 wire shape) */
export interface DirEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  ignored: boolean;
}

/* ───────────────────────── requests forwarded to the webview (§9.3 + §4.9) */

export interface RequestMap {
  sync: Record<string, never>;
  "conv.get": { convId: string; limit?: number; before?: string };
  "msg.full": { convId: string; msgId: string };
  "models.list": { query?: string; limit?: number };
  "files.list": { convId: string; path: string };
  "files.read": { convId: string; path: string };
  "files.search": { convId: string; query: string };
  "chat.send": { convId: string; text: string; attachments?: UploadAttachment[]; clientMsgId?: string };
  "chat.new": {
    mode: "chat" | "workspace";
    model?: string;
    workspace?: string;
    agentMode?: AgentMode;
    assistantId?: string;
    projectId?: string;
    text?: string;
    attachments?: UploadAttachment[];
  };
  "chat.stop": { convId: string };
  "chat.regenerate": { convId: string; messageId?: string };
  "chat.continue": { convId: string };
  "chat.compact": { convId: string; focus?: string };
  "approval.decide": { callId: string; decision: "once" | "always" | "deny" };
  "question.answer": { callId: string; answers: Record<string, string | string[]> | null };
  "tool.kill": { convId: string; callId: string };
  "tool.undo": { convId: string; messageId: string };
  "conv.update": { convId: string; patch: ConvPatch };
  "chat.version": { convId: string; msgId: string; dir: "prev" | "next" };
  "plan.decide": { convId: string; decision: "approve-ask" | "approve-auto" | "revise"; feedback?: string };
  /** bridge-only: issued by Rust's HTTP blob route */
  "blob.get": { convId: string; msgId: string; slot: "img" | "tool" | "att"; index: number };
}

export type RequestKind = keyof RequestMap;

export interface ConvPatch {
  title?: string;
  model?: string;
  agentMode?: AgentMode;
  pinned?: boolean;
  archived?: boolean;
  tools?: { web?: boolean; computer?: boolean };
}

export interface ResponseMap {
  sync: { conversations: ConvSummary[]; streaming: string[]; approvals: ApprovalInfo[]; questions: QuestionInfo[]; settings: PublicSettings };
  "conv.get": { conv: ConvDetail; messages: RMessage[]; hasMore: boolean };
  "msg.full": { message: RMessage };
  "models.list": { favorites: ModelLite[]; recent: ModelLite[]; results: ModelLite[] };
  "files.list": { entries: DirEntry[] };
  "files.read": { path: string; text: string; truncated: boolean; size: number; image?: string; kind?: string };
  "files.search": { paths: string[] };
  "chat.send": { messageId?: string; queued?: boolean; queuedId?: string; slash?: boolean };
  "chat.new": { convId: string; messageId?: string };
  "chat.stop": Record<string, never>;
  "chat.regenerate": Record<string, never>;
  "chat.continue": Record<string, never>;
  "chat.compact": Record<string, never>;
  "approval.decide": { applied: boolean };
  "question.answer": { applied: boolean };
  "tool.kill": Record<string, never>;
  "tool.undo": Record<string, never>;
  "conv.update": { conv: ConvSummary };
  "chat.version": Record<string, never>;
  "plan.decide": Record<string, never>;
  "blob.get": { dataUrl: string };
}

/** Kinds that change state (Rust refuses them for read-only devices; the bridge re-checks). */
export const WRITE_KINDS: ReadonlySet<RequestKind> = new Set<RequestKind>([
  "chat.send",
  "chat.new",
  "chat.regenerate",
  "chat.continue",
  "chat.compact",
  "approval.decide",
  "question.answer",
  "tool.undo",
  "conv.update",
  "chat.version",
  "plan.decide",
]);
/** Kinds that only reduce activity (allowed for read-only devices when readOnlyCanStop). */
export const STOP_KINDS: ReadonlySet<RequestKind> = new Set<RequestKind>(["chat.stop", "tool.kill"]);

/* ───────────────────────── server → client events (§9.4) */

export type RemoteEvent =
  | { type: "conv.upsert"; conv: ConvSummary }
  | { type: "conv.remove"; convId: string }
  | { type: "run.state"; convId: string; running: boolean }
  | { type: "approval.add"; approval: ApprovalInfo }
  | { type: "approval.remove"; callId: string; convId: string; outcome: "once" | "always" | "deny" | "cancelled"; by?: string }
  | { type: "question.add"; question: QuestionInfo }
  | { type: "question.remove"; callId: string; convId: string; cancelled?: boolean; by?: string }
  | { type: "toast"; text: string; level: "info" | "warn" | "error" }
  | { type: "conv.detail"; convId: string; conv: ConvDetail }
  | { type: "todos"; convId: string; todos: Todo[] }
  | { type: "msg.upsert"; convId: string; message: RMessage; afterId?: string }
  | { type: "msg.delta"; convId: string; msgId: string; field: "content" | "reasoning"; offset: number; text: string }
  | { type: "msg.delta"; convId: string; msgId: string; toolCalls: RToolCall[] }
  | { type: "msg.reset"; convId: string };

/* ───────────────────────── Tauri event payloads (Rust → webview) */

export interface DeviceRef {
  id: string;
  name: string;
  readOnly: boolean;
}

/** `remote:request` */
export interface BridgeRequest {
  reqId: number;
  device: DeviceRef;
  kind: string;
  payload: unknown;
}

/** `remote:subscriptions` */
export interface SubscriptionsNotice {
  convIds: string[];
  clients: number;
}

/** `remote:pair-request` */
export interface PairRequest {
  pendingId: string;
  deviceName: string;
  userAgent: string;
  ip: string;
  readOnly: boolean;
}

/** `remote:reconnect-request` (§4.9) */
export interface ReconnectRequest {
  deviceId: string;
  deviceName: string;
  oldIp: string;
  newIp: string;
}

/* ───────────────────────── limits (§6.3) */

export const LIMITS = {
  text: 200_000,
  title: 200,
  model: 200,
  path: 1024,
  id: 64,
  callId: 128,
  query: 200,
  focus: 2000,
  feedback: 20_000,
  attachments: 8,
  attName: 255,
  attMime: 100,
  /** data URL string length (base64 of 6 MiB plus header) */
  dataUrl: 8_388_608,
  textAttachment: 524_288,
  imageBytes: 4 * 1024 * 1024,
  pdfBytes: 6 * 1024 * 1024,
  audioBytes: 6 * 1024 * 1024,
  convGetDefault: 60,
  convGetMax: 200,
  modelsDefault: 30,
  modelsMax: 100,
  subscriptions: 8,
} as const;
