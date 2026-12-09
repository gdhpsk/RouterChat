import type {
  AuthStyle, CanonicalParam, ChatMessage, DecisionQuestion, Dialect, Endpoint, MessageStats, ModelInfo, ModelRef, ParamState,
  ProviderConfig, ProviderId, ProviderInfo, ProviderKind, Settings, StreamDelta,
} from "../core/types";

export interface ProviderQuirks {
  reasoningFields?: ("reasoning" | "reasoning_content")[];
  thinkTags?: boolean;
  contentChunks?: boolean;
  echoReasoningContent?: boolean;
  toolIdFormat?: "mistral9";
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  seedField?: "seed" | "random_seed";
  sse?: "lines" | "spec";
  returnsCost?: boolean;
  streamUsageOption?: boolean;
  imageToolResults?: boolean;
}

/** Which canonical params and which provider-scoped ParamSpec groups a provider shows/sends. */
export interface ParamSupport {
  canonical: CanonicalParam[];
  groups: string[];
}

export interface AccountInfo {
  label?: string;
  balanceUsd?: number | null;
  usageUsd?: number | null;
  limitUsd?: number | null;
  freeTier?: boolean;
  raw?: unknown;
}

export interface ProviderContext {
  cfg: ProviderConfig;
  def: ProviderDef;
  /** cfg.baseUrl ?? def.defaultBaseUrl, no trailing slash */
  baseUrl: string;
  fetchJson<T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown; headers?: Record<string, string>; timeoutMs?: number }): Promise<T>;
}

export interface ToolDef {
  name: string;
  description?: string;
  parameters: object;
  strict?: boolean;
}

export interface CanonicalParams {
  temperature?: number; topP?: number; topK?: number; minP?: number; topA?: number;
  frequencyPenalty?: number; presencePenalty?: number; repetitionPenalty?: number;
  seed?: number; logitBias?: Record<string, number>;
  maxTokens?: number; stop?: string[]; verbosity?: "low" | "medium" | "high";
  logprobs?: boolean; topLogprobs?: number;
  modalities?: string[]; imageConfig?: { aspectRatio?: string; imageSize?: string };
  audio?: { voice?: string; format?: string };
  speech?: { voice?: string; format?: string; speed?: number };
  videoConfig?: { duration?: number; resolution?: string; aspectRatio?: string };
  rerankTopN?: number;
  embeddingDimensions?: number;
  decisionQuestions?: Record<string, DecisionQuestion>;
  rerankDocs?: string[];
  reasoning?: { enabled?: boolean; effort?: string; budgetTokens?: number; exclude?: boolean; display?: "summarized" | "omitted" };
  responseFormat?: { type: "json_object" } | { type: "json_schema"; name: string; schema: object; strict?: boolean };
  toolChoice?: "auto" | "none" | "required" | { name: string };
  parallelToolCalls?: boolean;
  serviceTier?: string;
  user?: string;
  webSearch?: { enabled: boolean; maxResults?: number; contextSize?: "low" | "medium" | "high"; engine?: string; searchPrompt?: string };
  promptCache?: boolean;
}

export interface ChatRequest {
  ref: ModelRef;
  providerId: ProviderId;
  modelId: string;
  /** undefined = unknown model → provider defaults */
  model: ModelInfo | undefined;
  dialect: Dialect;
  system: string;
  /** stored format; pending/notice messages removed; BlobRefs already resolved to data: URLs */
  messages: ChatMessage[];
  tools: ToolDef[];
  params: CanonicalParams;
  /** provider-scoped specs written verbatim at their path (OpenRouter provider.*, plugins, transforms, models, …) */
  passthrough: Record<string, unknown>;
  /** user's free-form JSON, deep-merged into the wire body last */
  extraBody: Record<string, unknown>;
  stream: boolean;
  /** enabled params this provider/model can't take: shown as "not sent" */
  dropped: { key: string; reason: string }[];
  /** conversation id, for prompt_cache_key and logging only */
  convId?: string;
}

export interface WireRequest {
  url: string;
  method: "POST" | "GET";
  /** never contains the API key */
  headers: Record<string, string>;
  /** JSON text */
  body?: string;
  /** binary body (multipart uploads, audio); mutually exclusive with body */
  bodyBase64?: string;
  framing: "sse-lines" | "sse" | "ndjson" | "none";
  auth: { providerId: ProviderId; style: AuthStyle } | null;
  /** redacted copy for the raw/debug view */
  debugBody: unknown;
}

export type ParserOut = { delta: StreamDelta } | { meta: Partial<MessageStats> } | { status: string };

export interface StreamParser {
  push(ev: { event?: string; data: string }): ParserOut[];
  end(): ParserOut[];
}

export interface DialectExecuteHooks {
  signal: AbortSignal;
  onDelta: (d: StreamDelta) => void;
  onMeta: (m: Partial<MessageStats>) => void;
  onStatus?: (s: string) => void;
}

export interface DialectAdapter {
  dialect: Dialect;
  /** True for non-streaming REST endpoints (decisions, speech, transcription, embeddings, rerank, video, image). */
  nonStreaming?: boolean;
  buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest;
  createParser(req: ChatRequest): StreamParser;
  parseResponse(json: unknown, req: ChatRequest): ParserOut[];
  /** Optional custom transport execution (e.g. binary audio TTS, async video job polling, multipart STT). */
  execute?(req: ChatRequest, ctx: ProviderContext, wire: WireRequest, hooks: DialectExecuteHooks): Promise<unknown>;
  parseError(status: number, body: string, headers: Record<string, string>): ProviderError;
}

export type ProviderErrorCode =
  | "rate_limit" | "overloaded" | "context_length" | "auth" | "insufficient_credits" | "invalid_request" | "not_found"
  | "content_filter" | "network" | "timeout" | "server" | "unknown";

export class ProviderError extends Error {
  constructor(
    message: string,
    public status: number | null,
    public code: ProviderErrorCode,
    public retryable: boolean,
    public retryAfterMs: number | null,
    public raw?: unknown,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface ProviderDef {
  kind: ProviderKind;
  label: string;
  defaultBaseUrl: string;
  /** supported dialects, first = default */
  dialects: Dialect[];
  paths: Partial<Record<Dialect, string>>;
  auth: AuthStyle;
  keyOptional?: boolean;
  /** probe at startup (400 ms timeout) */
  local?: boolean;
  staticHeaders?: Record<string, string>;
  keyUrl?: string;
  docsUrl?: string;
  quirks: ProviderQuirks;
  params: ParamSupport;
  chooseDialect?(model: ModelInfo | undefined, cfg: ProviderConfig): Dialect;
  listModels(ctx: ProviderContext): Promise<ModelInfo[]>;
  account?(ctx: ProviderContext): Promise<AccountInfo | null>;
  /** OpenRouter only */
  endpoints?(ctx: ProviderContext, modelId: string): Promise<Endpoint[]>;
  finalize?(wire: WireRequest, req: ChatRequest, ctx: ProviderContext): WireRequest;
}

export interface ProviderStatus {
  loading: boolean;
  error?: string;
  fetchedAt?: number;
  count: number;
  /** key present per secret_status */
  hasKey: boolean;
  keyHint?: string;
  /** local server reachable */
  online?: boolean;
}

export interface CatalogState {
  /** merged, all enabled providers, hidden models removed */
  models: ModelInfo[];
  byRef: Record<ModelRef, ModelInfo>;
  /** family → refs across providers */
  families: Record<string, ModelRef[]>;
  status: Record<ProviderId, ProviderStatus>;
  accounts: Record<ProviderId, AccountInfo | null>;
  /** OpenRouter endpoints per ref */
  endpoints: Record<ModelRef, { status: "loading" | "ready" | "error"; data?: Endpoint[]; error?: string }>;
  /** OpenRouter /providers list (routing UI) */
  orProviders: ProviderInfo[];
  ready: boolean;
}

export interface RunModelArgs {
  request: ChatRequest;
  signal: AbortSignal;
  onDelta: (d: StreamDelta) => void;
  onMeta: (m: Partial<MessageStats>) => void;
  onStatus?: (s: string) => void;
}

export interface RunModelResult {
  /** redacted wire request for the debug store */
  request: unknown;
  /** response metadata (non-streaming: raw JSON without image payloads) */
  response: unknown;
}

/** Injected by P99 at init so the provider layer does not import the state package. */
export interface ProvidersDeps {
  getSettings(): Settings;
  updateSettings(fn: (s: Settings) => Settings): void;
  subscribeSettings(fn: () => void): () => void;
  kvGet<T>(key: string): Promise<T | undefined>;
  kvSet(key: string, value: unknown): Promise<void>;
  /** v0.3 OpenRouter key awaiting migration to Credential Manager, or "" */
  legacyApiKey(): string;
  clearLegacyApiKey(): void;
  /** report cloud reachability (false after a `network` error to a non-local provider, true after the next success) */
  setOnline(online: boolean): void;
}

/** P03 public surface (implemented in src/providers/index.ts). Declared here so consumers can type against it. */
export interface ProvidersApi {
  /** migrate legacy key, probe local servers, load catalogs (SWR), start background refresh */
  init(deps: ProvidersDeps): Promise<void>;
  runModel(a: RunModelArgs): Promise<RunModelResult>;
  /** titles, compaction, commit messages; only role + content are needed (ids, tree fields are filled internally) */
  runUtility(ref: ModelRef, system: string, messages: Pick<ChatMessage, "role" | "content">[], opts: { maxTokens: number; signal?: AbortSignal }): Promise<string>;
  buildChatRequest(args: {
    ref: ModelRef; system: string; messages: ChatMessage[]; params: ParamState; webSearch: boolean; tools: ToolDef[]; convId?: string; stream?: boolean;
  }): ChatRequest;
  previewWire(req: ChatRequest): WireRequest;
  parseModelRef(ref: string): { providerId: ProviderId; modelId: string };
  formatModelRef(providerId: ProviderId, modelId: string): ModelRef;
  getModel(ref: ModelRef): ModelInfo | undefined;
  getProviderDef(kind: ProviderKind): ProviderDef | undefined;
  listProviderDefs(): ProviderDef[];
  /** null until the first secret_status round trip finished; keyless (local / keyOptional) providers → true */
  providerHasKey(providerId: ProviderId): boolean | null;
  reloadCatalog(providerId?: ProviderId): Promise<void>;
  loadEndpoints(ref: ModelRef, force?: boolean): Promise<void>;
  account(providerId: ProviderId): Promise<AccountInfo | null>;
  setKey(providerId: ProviderId, key: string): Promise<{ ok: boolean; error?: string; account?: AccountInfo | null }>;
  deleteKey(providerId: ProviderId): Promise<void>;
  /** move the stored key to a new origin after a base-URL change (secret_rebind; Rust shows a native confirm). Updates catalog status. */
  rebindKey(providerId: ProviderId, origin: string): Promise<{ ok: boolean; error?: string }>;
  /** secret backend per provider ("file" = plaintext fallback, shown as "Not protected") */
  keyBackend(providerId: ProviderId): "credential-manager" | "file" | null;
  estimateCost(stats: MessageStats, model: ModelInfo | undefined): number | undefined;
  registerDialect(dialect: Dialect, loader: () => Promise<DialectAdapter>): void;
}
