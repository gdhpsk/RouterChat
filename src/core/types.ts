// RouterChat v1 shared data types. FROZEN CONTRACT: change only through docs/SPEC.md (P99).

/* ───────────────────────── identifiers */
/** Lowercase slug [a-z0-9-]{1,32}; never contains "/" or ":". */
export type ProviderId = string;
/** "<providerId>:<modelId>", split on the FIRST colon (model ids may contain ":"). */
export type ModelRef = string;
/** "rcblob:<sha256 hex>" pointing into the IndexedDB blobs store. */
export type BlobRef = string;
export type ConvMode = "chat" | "workspace";
export type Role = "system" | "user" | "assistant" | "tool";
export type AgentMode = "plan" | "read-only" | "ask" | "auto-edit" | "full";
export type Decision = "once" | "always" | "deny";
export type ToolStatus = "running" | "ok" | "error" | "denied" | "cancelled";
export type ShellKind = "powershell" | "pwsh" | "git-bash" | "cmd" | "wsl";
/** Ollama and LM Studio use "openai-chat" (their OpenAI-compatible endpoints); there is no native Ollama dialect in v1. */
export type Dialect =
  | "openai-chat"
  | "openai-responses"
  | "anthropic"
  | "gemini"
  | "decisions"
  | "speech"
  | "transcription"
  | "embeddings"
  | "rerank"
  | "video"
  | "image";
export type ProviderKind =
  | "openrouter" | "openai" | "anthropic" | "google" | "xai" | "groq" | "deepseek" | "mistral"
  | "together" | "fireworks" | "cerebras" | "ollama" | "lmstudio"
  | "openai-compatible" | "anthropic-compatible";

/* ───────────────────────── message parts */
export interface Attachment {
  id: string;
  kind: "image" | "pdf" | "audio" | "video" | "text";
  name: string;
  mime: string;
  /** BlobRef once persisted; a data: URL only transiently before ingest. */
  dataUrl?: string;
  /** decoded text for text-like files */
  text?: string;
  size: number;
  /** 320px JPEG thumbnail for images over 300 KB */
  thumbRef?: BlobRef;
  /** workspace-relative path when attached via @mention or the Files pane */
  path?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** opaque provider data that must round-trip (e.g. Gemini thought signatures) */
  extra?: Record<string, unknown>;
}

export type ReasoningFormat =
  | "anthropic-claude-v1" | "openai-responses-v1" | "google-gemini-v1" | "xai-responses-v1"
  | "deepseek-reasoning-content" | "openrouter" | "unknown";

export type ReasoningDetail =
  | { type: "reasoning.text"; text: string; signature?: string; format: ReasoningFormat; index?: number; id?: string }
  | { type: "reasoning.summary"; summary: string; format: ReasoningFormat; index?: number; id?: string }
  | { type: "reasoning.encrypted"; data: string; format: ReasoningFormat; index?: number; id?: string };

export interface Annotation {
  type: string;
  url_citation?: { url: string; title?: string; content?: string; start_index?: number; end_index?: number };
  [k: string]: unknown;
}

export interface TokenLogprob {
  token: string;
  logprob: number;
  top_logprobs?: { token: string; logprob: number }[];
}

export interface MessageStats {
  /** provider-native model id that answered */
  model?: string;
  /** ref that was requested */
  ref?: ModelRef;
  /** upstream provider name (OpenRouter routing) or provider label */
  provider?: string;
  providerId?: ProviderId;
  dialect?: Dialect;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  cost?: number;
  /** true when computed from catalog pricing (shown as "~$") */
  costEstimated?: boolean;
  durationMs?: number;
  ttftMs?: number;
  finishReason?: string;
  nativeFinishReason?: string;
  generationId?: string;
  rateLimit?: { remainingRequests?: number; remainingTokens?: number; resetAt?: number };
}

export interface DiffLine {
  type: "ctx" | "add" | "del" | "gap";
  text: string;
  a?: number;
  b?: number;
}

export interface ToolMeta {
  path?: string;
  from?: string;
  to?: string;
  created?: boolean;
  backup?: string;
  /** gzip text snapshot before the change; null = the file did not exist */
  previousRef?: BlobRef | null;
  afterRef?: BlobRef;
  /** precomputed display diff, at most 600 lines */
  hunks?: DiffLine[];
  added?: number;
  removed?: number;
  command?: string;
  exitCode?: number | null;
  background?: boolean;
  [k: string]: unknown;
}

export interface MessageVia {
  deviceId: string;
  deviceName: string;
}

export interface GeneratedAudio {
  /** BlobRef once persisted, or data:/https: URL transiently */
  ref: string;
  mime: string;
  transcript?: string;
  /** provider audio id for multi-turn audio references (OpenAI) */
  id?: string;
  expiresAt?: number;
}

export interface GeneratedVideo {
  /** BlobRef once persisted, or data:/https: URL transiently */
  ref: string;
  mime: string;
  posterRef?: string;
  durationSec?: number;
}

export type DecisionQuestion =
  | { type: "score"; instructions: string; criteria: string[] }
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> };

export type DecisionAnswer =
  | { type: "score"; score: number; legend?: Record<string, string>; probabilities?: Record<string, number>; confidence?: number }
  | { type: "noul"; noul: number; confidence?: number }
  | { type: "choice"; choice: string; probabilities?: Record<string, number>; confidence?: number };

export interface DecisionResult {
  id?: string;
  model?: string;
  provider?: string;
  answers: Record<string, DecisionAnswer>;
  /** snapshot of questions sent so the scorecard can render instructions & option descriptions */
  questions?: Record<string, DecisionQuestion>;
}

export interface DecisionRubric {
  presetId?: string;
  name?: string;
  questions: Record<string, DecisionQuestion>;
}

export interface EmbeddingItem {
  index: number;
  input: string;
  vector: number[];
}

export interface EmbeddingResult {
  model?: string;
  provider?: string;
  dimensions: number;
  items: EmbeddingItem[];
}

export interface RerankItem {
  index: number;
  relevanceScore: number;
  document: string;
}

export interface RerankResult {
  id?: string;
  model?: string;
  provider?: string;
  query: string;
  results: RerankItem[];
}

export interface ChatMessage {
  id: string;
  convId: string;
  /** previous message on the path; null for a root */
  parentId: string | null;
  /** insertion order within the conversation (monotonic) */
  seq: number;
  role: Role;
  content: string;
  createdAt: number;
  /** all messages produced by one engine turn share this id (the user message's id) */
  turnId?: string;
  reasoning?: string;
  reasoningDetails?: ReasoningDetail[];
  attachments?: Attachment[];
  /** generated images: BlobRef or https URL */
  images?: string[];
  /** generated audio clips (OpenAI / Gemini / OpenRouter audio output) */
  audio?: GeneratedAudio[];
  /** generated videos (Veo / Sora / OpenRouter video output) */
  videos?: GeneratedVideo[];
  /** structured decision evaluation result (/api/alpha/decisions) */
  decision?: DecisionResult;
  /** vector embeddings result (/embeddings) */
  embedding?: EmbeddingResult;
  /** document rerank result (/rerank) */
  rerank?: RerankResult;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  annotations?: Annotation[];
  logprobs?: TokenLogprob[];
  stats?: MessageStats;
  error?: string;
  /** ProviderError.code, EngineErrorCode, "stream_dropped" (failed after ≥ 1 delta) or "interrupted" (app closed mid-turn) */
  errorCode?: string;
  pending?: boolean;
  /** agent tool result (role "tool") */
  toolName?: string;
  toolStatus?: ToolStatus;
  toolMeta?: ToolMeta;
  /** BlobRefs */
  toolImages?: string[];
  toolDurationMs?: number;
  /** a file change from this tool was reverted */
  undone?: boolean;
  /** compaction summary (role "user") */
  summary?: boolean;
  /** UI-only notice row (role "system"); never sent to a model */
  notice?: boolean;
  /** sent from a remote device */
  via?: MessageVia;
  /** a debug record exists in the debug store */
  hasDebug?: boolean;
  /** reserved for multi-model compare (C11, Later); v1 never sets it */
  compareGroup?: string;
  artifactIds?: string[];
}

/* ───────────────────────── conversations */
export interface Todo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface PlanProposal {
  /** assistant message that called propose_plan */
  msgId: string;
  markdown: string;
  status: "pending" | "approved" | "revised" | "rejected";
  createdAt: number;
}

export interface ChatTools {
  web: boolean;
  /** MCP server ids enabled for this conversation, or "all" enabled servers; [] = none */
  connectors: string[] | "all";
  computer: boolean;
}

export interface ParamState {
  /** which params are sent */
  enabled: Record<string, boolean>;
  /** current values (kept when disabled) */
  values: Record<string, unknown>;
  /** free-form JSON deep-merged into the wire body last */
  extraBody: string;
}

export interface Conversation {
  id: string;
  title: string;
  titleSource: "default" | "auto" | "user";
  mode: ConvMode;
  model: ModelRef;
  systemPrompt: string;
  params: ParamState;
  tools: ChatTools;
  createdAt: number;
  updatedAt: number;
  /** visible path = walk parents from this message; null = empty conversation */
  currentLeafId: string | null;
  pinned?: boolean;
  archived?: boolean;
  tags?: string[];
  projectId?: string;
  assistantId?: string;
  /** not persisted, no memory */
  incognito?: boolean;
  /** absolute folder path (Workspace mode) */
  workspace?: string;
  agentMode?: AgentMode;
  /** "always allow" keys chosen in this conversation (tool names or "run_command:<prefix>") */
  alwaysAllow?: string[];
  todos?: Todo[];
  plan?: PlanProposal;
  /** active Decisions API rubric for this conversation (/api/alpha/decisions) */
  decisionRubric?: DecisionRubric;
  /** candidate documents for Rerank models (/rerank) */
  rerankDocs?: string[];
  /** denormalised for sidebar/title bar without loading messages */
  messageCount: number;
  nextSeq: number;
  /** ≤ 140 chars of the last user/assistant text */
  preview: string;
  totalCost: number;
  totalTokens: number;
  lastContextTokens: number;
  unread?: boolean;
  lastError?: string;
  lastRunAt?: number;
}

/* ───────────────────────── library */
export interface KnowledgeFile {
  id: string;
  name: string;
  /** absolute path when added from disk */
  path?: string;
  mime: string;
  size: number;
  tokens: number;
  chunkCount: number;
  addedAt: number;
}

export interface Project {
  id: string;
  name: string;
  emoji?: string;
  color?: string;
  instructions: string;
  knowledge: KnowledgeFile[];
  defaultModel?: ModelRef;
  defaultAssistantId?: string;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
}

export interface Assistant {
  id: string;
  name: string;
  emoji: string;
  color?: string;
  description: string;
  model?: ModelRef;
  instructions: string;
  params?: ParamState;
  tools?: Partial<ChatTools>;
  agentMode?: AgentMode;
  /** conversation starters shown on the empty state */
  starters: string[];
  builtIn?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PromptTemplate {
  id: string;
  name: string;
  /** text with {{var}}, {{var:default}}, {{var|a|b}}, {{clipboard}}, {{date}}, {{selection}} */
  body: string;
  tags: string[];
  description?: string;
  /** optional slash name, e.g. "commit" → /commit */
  shortcut?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  useCount?: number;
}

export interface MemoryItem {
  id: string;
  text: string;
  scope: "global" | { projectId: string };
  source: "user" | "model";
  convId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface KnowledgeChunk {
  id: string;
  projectId: string;
  fileId: string;
  index: number;
  text: string;
  tokens: number;
  heading?: string;
}

export type ArtifactType = "html" | "svg" | "mermaid" | "markdown" | "code" | "react";

export interface ArtifactVersion {
  content: string;
  /** code artifacts: language id */
  language?: string;
  msgId: string;
  createdAt: number;
}

export interface Artifact {
  id: string;
  convId: string;
  title: string;
  type: ArtifactType;
  versions: ArtifactVersion[];
  createdAt: number;
  updatedAt: number;
}

export interface UsageRow {
  /** `${day}|${ref}|${projectId ?? ""}` */
  key: string;
  /** local date YYYY-MM-DD */
  day: string;
  ref: ModelRef;
  providerId: ProviderId;
  projectId?: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  cost: number;
  /** any part of cost was estimated */
  estimated: boolean;
}

export interface SearchHit {
  convId: string;
  msgId: string;
  role: Role;
  snippet: string;
  /** offset of the match inside snippet */
  matchStart: number;
  matchLength: number;
  createdAt: number;
}

/* ───────────────────────── runs and approvals */
export type RunStatus = "running" | "waiting" | "paused" | "error";

export interface RunState {
  convId: string;
  status: RunStatus;
  turnId: string;
  startedAt: number;
  step: number;
  maxSteps: number;
  /** human text for the status line, e.g. "Running npm test" */
  activity?: string;
  pausedReason?: "max-steps" | "budget";
  error?: string;
}

export interface QueuedInput {
  id: string;
  text: string;
  attachments: Attachment[];
  via?: MessageVia;
  createdAt: number;
}

export type ApprovalRisk = "read" | "write" | "exec" | "network" | "computer" | "external";

/** who is asking, shown on the approval card ("Agent", "MCP · github", "Computer use") */
export type ApprovalSource =
  | { kind: "agent" }
  | { kind: "mcp"; serverId: string; serverName: string }
  | { kind: "computer" }
  | { kind: "custom" };

export type ApprovalPreview =
  | { kind: "command"; command: string; cwd?: string }
  | { kind: "diff"; path: string; hunks: DiffLine[]; added: number; removed: number }
  | { kind: "paths"; paths: string[] }
  | { kind: "computer"; description: string }
  | { kind: "json"; json: string };

export interface PendingApproval {
  callId: string;
  convId: string;
  /** assistant message containing the call */
  msgId: string;
  toolName: string;
  source: ApprovalSource;
  /** "Run command: npm test" */
  title: string;
  /** why approval is needed */
  reason: string;
  risk: ApprovalRisk;
  /** paths outside the workspace */
  outside: string[];
  /** raw JSON arguments, ≤ 16 KB */
  args: string;
  preview?: ApprovalPreview;
  /** "Always allow" is offered */
  canAlways: boolean;
  /** what "always" adds to alwaysAllow, e.g. "write_file" or "run_command:npm" */
  alwaysKey: string;
  createdAt: number;
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface QuestionItem {
  id: string;
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: QuestionOption[];
}

export interface PendingQuestion {
  callId: string;
  convId: string;
  msgId: string;
  questions: QuestionItem[];
  createdAt: number;
}

/* ───────────────────────── MCP */
export type McpApprovalPolicy = "ask" | "read-free" | "all-free";

export interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  approval: McpApprovalPolicy;
  timeoutSeconds?: number;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}

export interface McpServerState {
  status: "off" | "connecting" | "connected" | "error";
  error?: string;
  tools: McpTool[];
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
}

/* ───────────────────────── providers and models (data) */
export type AuthStyle = { type: "bearer" } | { type: "header"; name: string } | { type: "none" };

/** Persisted in Settings.providers. Never contains secrets. */
export interface ProviderConfig {
  id: ProviderId;
  kind: ProviderKind;
  label: string;
  enabled: boolean;
  baseUrl?: string;
  dialect?: Dialect;
  headers?: Record<string, string>;
  manualModels?: string[];
  hiddenModels?: string[];
  /** "…a1b2", mirror of secret_status for instant UI */
  keyHint?: string;
  lastError?: string;
}

export type Modality =
  | "text"
  | "image"
  | "pdf"
  | "audio"
  | "video"
  | "file"
  | "speech"
  | "transcription"
  | "embeddings"
  | "rerank"
  | "decisions";

export interface ReasoningCaps {
  control: "effort" | "budget" | "adaptive" | "toggle" | "fixed";
  efforts?: string[];
  budget?: { min: number; max: number };
  canDisable: boolean;
  visible: "full" | "summary" | "none";
  roundTrip?: "signature" | "encrypted" | "reasoning_content" | null;
}

export type CanonicalParam =
  | "temperature" | "topP" | "topK" | "minP" | "topA" | "frequencyPenalty" | "presencePenalty"
  | "repetitionPenalty" | "seed" | "logitBias" | "maxTokens" | "stop" | "verbosity" | "logprobs"
  | "topLogprobs" | "modalities" | "imageConfig" | "audio" | "speech" | "videoConfig" | "rerankTopN"
  | "embeddingDimensions" | "reasoning" | "responseFormat" | "tools"
  | "toolChoice" | "parallelToolCalls" | "serviceTier" | "user" | "webSearch" | "promptCache";

export interface ModelCaps {
  input: Modality[];
  output: Modality[];
  tools: boolean;
  toolChoice: boolean;
  parallelTools: boolean;
  reasoning: ReasoningCaps | null;
  structured: "json_schema" | "json_object" | null;
  webSearch: "native" | "plugin" | null;
  promptCaching: "auto" | "explicit" | null;
  contextLength?: number;
  maxOutput?: number;
  /** canonical params accepted; null = unknown → provider default set */
  params: CanonicalParam[] | null;
  source: "provider" | "openrouter-match" | "override" | "default";
}

export interface ModelInfo {
  /** provider-native model id (NOT the ref) */
  id: string;
  name: string;
  description?: string;
  created?: number;
  context_length?: number;
  pricing?: {
    prompt?: string; completion?: string; request?: string; image?: string; web_search?: string;
    internal_reasoning?: string; input_cache_read?: string; input_cache_write?: string;
  };
  architecture?: { modality?: string; input_modalities?: string[]; output_modalities?: string[]; tokenizer?: string };
  top_provider?: { context_length?: number | null; max_completion_tokens?: number | null; is_moderated?: boolean };
  supported_parameters?: string[];
  canonical_slug?: string;
  hugging_face_id?: string;
  ref: ModelRef;
  providerId: ProviderId;
  caps: ModelCaps;
  /** USD per 1M tokens (request/image: USD per unit) */
  price?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; request?: number; image?: number; reasoning?: number };
  /** cross-provider grouping key, e.g. "anthropic/claude-sonnet-4.5" */
  family?: string;
  /** local servers: model loaded in memory */
  loaded?: boolean;
  /** OpenRouter catalog id used for enrichment */
  orMatch?: string;
  /** free to use (price 0 or ":free") */
  free?: boolean;
  local?: boolean;
}

/** One OpenRouter endpoint serving a model (GET /models/{id}/endpoints). */
export interface Endpoint {
  name: string;
  model_id?: string;
  provider_name: string;
  tag: string;
  context_length?: number;
  max_completion_tokens?: number | null;
  max_prompt_tokens?: number | null;
  quantization?: string | null;
  service_tier?: string | null;
  pricing?: { prompt?: string; completion?: string; request?: string; image?: string; input_cache_read?: string; discount?: number };
  supported_parameters?: string[];
  supports_tool_choice?: Record<string, boolean>;
  supports_implicit_caching?: boolean;
  status?: number;
  uptime_last_30m?: number | null;
  uptime_last_1d?: number | null;
  latency_last_30m?: number | null;
  throughput_last_30m?: number | null;
}

/** OpenRouter /providers entry. */
export interface ProviderInfo {
  name: string;
  slug: string;
  headquarters?: string | null;
  datacenters?: string[];
  privacy_policy_url?: string | null;
  status_page_url?: string | null;
}

/** Streaming delta contract shared by every dialect parser and the engine. */
export interface StreamDelta {
  /** appended */ content?: string;
  /** appended */ reasoning?: string;
  /** appended */ reasoningDetails?: ReasoningDetail[];
  /** appended (data: URLs or https) */ images?: string[];
  /** appended */ audio?: GeneratedAudio[];
  /** appended */ videos?: GeneratedVideo[];
  /** replaces: structured Decisions API result */ decision?: DecisionResult;
  /** replaces: vector embeddings result */ embedding?: EmbeddingResult;
  /** replaces: document rerank result */ rerank?: RerankResult;
  /** replaces: full accumulated list */ toolCalls?: ToolCall[];
  /** appended */ annotations?: Annotation[];
  /** appended */ logprobs?: TokenLogprob[];
}

/* ───────────────────────── settings */
export interface WorkspaceInfo {
  /** absolute path, unique (case-insensitive) */
  path: string;
  name: string;
  lastUsedAt: number;
  pinned?: boolean;
  instructions?: string;
  defaultModel?: ModelRef;
  defaultAgentMode?: AgentMode;
  connectors?: string[] | "all";
  /** user confirmed the Full access explanation for this folder ("Don't ask again") */
  fullAccessConfirmed?: boolean;
}

export interface RemoteSettings {
  enabled: boolean;
  bind: string[];
  port: number;
  requireConfirm: boolean;
  allowAlways: boolean;
  allowEscalation: boolean;
  readOnlyCanStop: boolean;
  keepAwake: boolean;
  extraHosts: string[];
  behindProxy: boolean;
  idleExpiryDays: number;
  maxDevices: number;
}

export type SettingsSection =
  | "general" | "appearance" | "providers" | "models" | "chat-defaults"
  | "agent" | "connectors" | "computer" | "remote" | "keyboard" | "usage" | "data" | "about";

/** Library page tabs (assistants, prompts and memory moved out of Settings) */
export type LibraryTab = "assistants" | "prompts" | "projects" | "memory";

/** what a picked model is for; decides the full picker's title and action labels */
export type ModelPurpose = "conversation" | "default-chat" | "default-workspace" | "assistant" | "utility" | "workspace" | "onboarding";

export interface VoiceSettings {
  /** Preferred STT (Transcription) model ref (e.g. "openrouter:openai/whisper-1"); null = auto-select */
  sttModel: ModelRef | null;
  /** Preferred TTS (Speech) model ref (e.g. "openrouter:openai/gpt-4o-mini-tts"); null = browser speechSynthesis */
  ttsModel: ModelRef | null;
  /** Voice identifier for Speech/TTS models */
  ttsVoice: string;
  /** Playback/generation speed (0.5 – 2.0) */
  ttsSpeed: number;
  /** Talk-to-AI mode: auto-send transcribed speech straight to the active chat model */
  autoSend: boolean;
  /** Auto-speak AI replies aloud after a voice turn completes */
  autoSpeak: boolean;
  /** Hands-free continuous conversation: start listening again after AI finishes speaking */
  continuous: boolean;
}

export interface Settings {
  version: 2;
  // General
  startupMode: ConvMode | "last";
  sendOnEnter: boolean;
  autoTitle: boolean;
  developerMode: boolean;
  notifications: { approvals: boolean; runFinished: boolean; minRunSeconds: number; sound: boolean };
  // Appearance
  theme: "system" | "light" | "dark";
  accent: "indigo" | "blue" | "teal" | "orange" | "pink";
  density: "comfortable" | "compact";
  /** 0.875 – 1.25 */
  fontScale: number;
  /** "" = default mono stack */
  codeFont: string;
  showStats: "hover" | "always" | "never";
  reduceMotion: "system" | "on" | "off";
  // Providers & models
  providers: ProviderConfig[];
  defaultModels: { chat: ModelRef; workspace: ModelRef };
  favorites: ModelRef[];
  /** most recent first, ≤ 12 (maintained by the engine) */
  recentModels: ModelRef[];
  /** model for titles and compaction; null = the conversation's model */
  utilityModel: ModelRef | null;
  enrichFromOpenRouter: boolean;
  preferDirect: boolean;
  /** family → preferred ref */
  familyRoutes: Record<string, ModelRef>;
  hiddenModels: ModelRef[];
  // Chat defaults
  defaultSystemPrompt: string;
  defaultParams: ParamState;
  /** tools new Chat-mode conversations start with (connectors/computer have their own defaults) */
  defaultTools: { web: boolean };
  defaultAssistantId: string | null;
  /** open the Artifacts pane on a turn's first artifact */
  artifactsAutoOpen: boolean;
  // Agent
  defaultAgentMode: AgentMode;
  maxAgentSteps: number;
  agentInstructions: string;
  loadProjectInstructions: boolean;
  attachMentions: boolean;
  /** command prefixes auto-approved in "ask" mode, e.g. "npm test", "git status" */
  commandAllow: string[];
  /** preferred shell for run_command and integrated terminal (undefined = default) */
  shell?: ShellKind;
  /** run workspace/global lifecycle hooks (PreToolUse, PostToolUse, TurnEnd); default true */
  hooksEnabled?: boolean;
  workspaces: WorkspaceInfo[];
  // Connectors
  mcpServers: McpServerConfig[];
  connectorDefaults: { chat: "none" | "all"; workspace: "none" | "all" };
  // Computer use
  computer: { hideWindow: boolean; maxWidth: number; keepScreens: number; settleMs: number; keepFullScreenshots: number; explainerSeen: boolean };
  // Memory (S)
  memoryEnabled: boolean;
  // Budget
  budget: { dailyUsd: number | null; monthlyUsd: number | null; action: "warn" | "block" };
  // Remote
  remote: RemoteSettings;
  // Desktop
  /** quickAskHotkey is the ONLY source of the desktop.quickAsk binding (never in keybindings); null = off */
  desktop: { closeToTray: boolean; quickAskHotkey: string | null; launchAtLogin: boolean; checkUpdates: boolean; updateChannel: "stable" | "beta" };
  /** commandId → accelerator(s) ("Ctrl+Shift+K"); null = unbound; missing = defaults */
  keybindings: Record<string, string | string[] | null>;
  // Voice / Talk-to-AI (STT → AI → TTS)
  voice?: VoiceSettings;
  onboardingDone: boolean;
  dismissedTips: string[];
}
