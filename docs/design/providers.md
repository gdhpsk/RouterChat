# RouterChat: multi-provider design

Status: design proposal for v0.4+. Analysis only, no code was changed.
Author role: API integration architect. Date: 2026-12-06.

## 0. Summary of decisions

1. **Separate the wire protocol ("dialect") from the vendor ("provider").** RouterChat needs four
   streaming dialects, maybe five. Every vendor is configuration (base URL, auth, quirks, catalog
   loader, parameter overlay) on top of one of them:
   - `openai-chat`: Chat Completions. Used by OpenRouter, OpenAI (fallback), Groq, DeepSeek, Mistral, Together, Fireworks, Cerebras, the Gemini OpenAI-compat endpoint, Ollama, LM Studio and generic servers.
   - `openai-responses`: OpenAI (default), xAI (default, because its Chat Completions is deprecated), LM Studio, and the OpenRouter beta.
   - `anthropic`: the Messages API. Used by Anthropic, and also the Anthropic-compatible endpoints of Ollama, LM Studio and DeepSeek.
   - `gemini`: native `streamGenerateContent`. Phase 4. Until then Google goes through the compat endpoint.
   - `ollama`: native NDJSON `/api/chat`. Optional, only for `num_ctx`/`keep_alive`.
2. **All model HTTP goes through Rust** (`src-tauri/src/net.rs`). It uses a shared `reqwest::Client`, frames
   SSE/NDJSON in Rust and delivers events to TS in batches over `tauri::ipc::Channel`. Cancelling is an
   explicit `net_cancel(id)` command. Each stream ends with an `End`/`Error`/`Cancelled` event. The TS side
   resolves on that event, not when `invoke` resolves, which avoids the Channel/command ordering race.
   As a result the webview never depends on CORS. That matters most for Anthropic's opt-in browser header,
   Ollama's `OLLAMA_ORIGINS`, LM Studio's CORS toggle and corporate proxies.
3. **API keys live in Windows Credential Manager**, through `keyring = "=3.6.3"` with feature `windows-native`
   (MSRV 1.75, which works with the Rust 1.92 pin). Each provider gets its own entry. **Each key is bound to the origin of its base URL.**
   Rust only adds the key to requests whose URL origin matches. The frontend only ever sees `present` + a `…abcd` hint.
   `localStorage` keys are migrated once and then erased.
4. **`ModelRef = "<providerId>:<modelId>"`, split on the first colon.** Provider ids match `[a-z0-9-]{1,32}` and never contain `/` or `:`,
   so OpenRouter ids such as `openai/gpt-oss-120b:free` survive. Unprefixed legacy ids resolve to `openrouter:`.
5. **The canonical history format stays `ChatMessage`.** Opaque reasoning state from every provider is normalised into
   OpenRouter's existing `reasoning_details` schema (`reasoning.text` + `signature`, `reasoning.encrypted`,
   `reasoning.summary`) with a `format` tag. Each adapter re-emits only the entries whose format it owns.
   Switching providers mid-chat therefore cannot send foreign signatures, which is a 400 on Anthropic.
6. **Parameters keep their current `ParamState` keys** (no migration). Each `ParamSpec` gains
   `scope` (which providers show it) and `canonical` (which normalised field it feeds). Adapters map canonical → wire.
   Unsupported params are **dropped with a visible "not sent" chip** rather than causing a 400.
   OpenRouter-only groups (Provider Routing, Max Price, Plugins, the OpenRouter group, Fallback models, suffixes) disappear for other providers.
7. **The OpenRouter public catalog doubles as a free metadata database.** Direct-provider models are matched to OpenRouter entries
   by normalised slug or `hugging_face_id`. That supplies context length, pricing, modalities and `supported_parameters` that the vendor's
   own `/models` lacks, which is true for OpenAI, Groq, DeepSeek and others. The picker groups the same model across providers into one row with "via" chips.

---

## 1. Current state (what has to change)

| Area | Today | Problem for multi-provider |
|---|---|---|
| `src/api.ts` | `API_BASE` constant; `fetch()` from the webview; one SSE parser for OpenRouter's chunk shape; `toApiMessages` emits OpenAI format; `buildHeaders` adds OpenRouter attribution | Everything assumes OpenAI chat format + OpenRouter extras; CORS-dependent; key passed from JS |
| `src/params.ts` | 60+ `ParamSpec`s, `buildBody()` writes OpenRouter body directly (`$plugin`, `$suffix`, `provider.*`) | No notion of where a param is valid; body is wire format |
| `src/types.ts` | `ModelInfo` = OpenRouter `/models` shape; `Settings.apiKey` single string in localStorage; `Conversation.model` bare id | No provider, no normalised capabilities |
| `App.tsx` | `generateOnce` → `runChat({apiKey, body, headers})`; compaction/title also call `runChat`/`generateTitle` directly; `fetchModels/Providers/Endpoints` on startup | Needs a provider-agnostic entry point |
| `ModelPicker`, `ParamsPanel`, `QuickControls` | Capability = `supported_parameters.includes(...)`, endpoints list | Needs `caps` from any provider |
| `src-tauri/src/mcp.rs` (HTTP SSE) | decodes **each network chunk** with `String::from_utf8_lossy` | Pre-existing bug: a multi-byte UTF-8 char (or `\r\n`) split across chunks becomes U+FFFD. The shared framer in `net.rs` (decode only complete lines) should replace it |

The send pipeline in `App.tsx` (`buildRequestBody` → `generateOnce` → accumulate `StreamDelta` with a 33 ms flush) is
fine as is. The design keeps `StreamDelta` and the `onDelta`/`onMeta` callback contract, so App changes stay small.

---

## 2. Provider facts (verified Dec 2026, see sources at end)

| Provider | Base URL | Auth | Dialect(s) | Model list | Reasoning on the wire | Notable quirks |
|---|---|---|---|---|---|---|
| OpenRouter | `https://openrouter.ai/api/v1` | `Authorization: Bearer` | openai-chat (+ responses beta, + anthropic-compat `/messages`) | `/models` (public, rich), `/providers`, `/models/{id}/endpoints`, `/key`, `/credits` | `delta.reasoning`, `delta.reasoning_details[]` (must be passed back intact, incl. `signature`) | Provider routing, plugins, `:suffix`, `models` fallbacks, `usage.cost`, `HTTP-Referer`/`X-Title`; Responses API ignores `reasoning.exclude` |
| OpenAI | `https://api.openai.com/v1` | Bearer (+ optional `OpenAI-Organization`, `OpenAI-Project`) | **responses (default)**, openai-chat | `/models` (ids only: enrich from OR) | Chat: none (only `reasoning_tokens`). Responses: `response.reasoning_summary_text.delta` + reasoning items with `encrypted_content` (`include:["reasoning.encrypted_content"]`, `store:false`) | Reasoning models: `max_completion_tokens`/`max_output_tokens`, reject non-default `temperature/top_p`; Responses has no `stop` |
| Anthropic | `https://api.anthropic.com/v1` | `x-api-key` + `anthropic-version: 2023-06-01` (+ `anthropic-beta` list) | anthropic | `/v1/models` (paginated `has_more`/`last_id`; use any capability/limit fields if present, else enrich) | `thinking` blocks: `thinking_delta`, `signature_delta`; `redacted_thinking`; `usage.output_tokens_details.thinking_tokens` on final `message_delta` | `max_tokens` **required**; newer models: `thinking:{type:"adaptive", display:"summarized"\|"omitted"}` + `output_config.effort` (`low…max`); legacy models: `thinking:{type:"enabled", budget_tokens}`; thinking blocks must be passed back unmodified in tool loops; browser CORS needs `anthropic-dangerous-direct-browser-access` (moot with proxy) |
| Google Gemini | native `https://generativelanguage.googleapis.com/v1beta`; compat `…/v1beta/openai/` | `x-goog-api-key` (native) / Bearer (compat) | openai-chat (compat, P2) → gemini native (P4) | native `/models` (`inputTokenLimit`, `outputTokenLimit`, `supportedGenerationMethods`, `thinking`), compat `/models` | compat: `reasoning_effort` (`minimal…xhigh`, model-dependent) **or** `extra_body.google.thinking_config` (never both); native: `parts[].thought=true`, `thoughtSignature` | Gemini 3+ cannot disable thinking; thought signatures on tool calls must round-trip (compat: preserve the tool call's `extra_content`); `cached_content` via `extra_body.google` |
| xAI | `https://api.x.ai/v1` | Bearer | **responses (default)**, openai-chat (deprecated) | `/models` (+ `/language-models` if available) | Responses: encrypted reasoning item; must be sent back | `reasoning_effort` support varies per Grok model (some reject it); reasoning can't be disabled on current models |
| Groq | `https://api.groq.com/openai/v1` | Bearer | openai-chat | `/models` (`context_window`) | `reasoning_format: "parsed"` → `message.reasoning`; `raw` puts `<think>` in content (400 with tools/JSON) | `reasoning_format` and `include_reasoning` mutually exclusive; `reasoning_effort` on some models; no `logprobs`/`logit_bias` |
| DeepSeek | `https://api.deepseek.com` (`/v1` alias) | Bearer | openai-chat (+ anthropic-compat) | `/models`, `/user/balance` | `delta.reasoning_content`; thinking via `thinking:{type:"enabled"}` + `reasoning_effort` (`low\|high\|max`), on by default | **With `tools` present, `reasoning_content` of all previous assistant turns must be sent back or the API returns 400**; temperature/penalties ignored in thinking mode |
| Mistral | `https://api.mistral.ai/v1` | Bearer | openai-chat (+quirks) | `/models` (has `capabilities` + `max_context_length`) | `reasoning_effort`; `message.content` becomes an **array of chunks** (`thinking` + `text`) | `random_seed` not `seed`; `safe_prompt`; tool-call ids must be 9 alphanumerics (remap) |
| Together | `https://api.together.xyz/v1` | Bearer | openai-chat | `/models` (type, context_length, pricing) | `delta.reasoning` | supports `top_k`, `min_p`, `repetition_penalty` |
| Fireworks | `https://api.fireworks.ai/inference/v1` | Bearer | openai-chat | `/models` | `delta.reasoning_content` | ids like `accounts/fireworks/models/…`; `top_k`, `min_p`, `repetition_penalty` |
| Cerebras | `https://api.cerebras.ai/v1` | Bearer | openai-chat | `/models` | `delta.reasoning` | small param surface; `reasoning_effort` on gpt-oss-style models |
| Ollama | `http://localhost:11434` (`/v1` compat) | none | openai-chat (compat), anthropic-compat, optional native NDJSON | `/api/tags` + `/api/show` (has `capabilities: ["tools","thinking","vision",…]`, context) | compat: `delta.reasoning`; `think` extension | compat cannot set `num_ctx`; webview origin `http://tauri.localhost` not in default `OLLAMA_ORIGINS` (moot with proxy) |
| LM Studio | `http://localhost:1234` (`/v1`) | none (non-empty `x-api-key` for `/v1/messages`) | openai-chat, responses (0.3.29+), anthropic-compat `/v1/messages` (0.4.1+) | `/v1/models`; native `/api/v1/models` (0.4+) or `/api/v0/models` for loaded state/context | Responses reasoning items; chat: `reasoning_content`/`reasoning` (version dependent) | CORS off by default (moot with proxy) |
| Generic OpenAI-compatible | user URL | optional Bearer / custom header | openai-chat | `/models` or manual list | try `reasoning`, `reasoning_content`, `<think>` tags | everything optional |
| Generic Anthropic-compatible | user URL | `x-api-key` | anthropic | `/models` or manual | as Anthropic | |

Out of scope for now, with notes for later:
- Azure OpenAI is just openai-chat/responses with an `api-key` header and a deployment URL, so it could be added as a template.
- Bedrock needs SigV4. That would be Rust work in `net.rs`.
- Vertex needs OAuth via ADC.

---

## 3. Architecture

```
 React UI (ModelPicker, ParamsPanel, Settings ▸ Providers)
        │ ModelRef, ParamState
        ▼
 src/providers/run.ts  runModel()          ← the only entry App.tsx calls
        │  canonical ChatRequest (canonical.ts)
        ▼
 Dialect adapter (dialects/*.ts)           ← buildRequest / createParser / parseError
        │  WireRequest {url, headers, body, framing, auth}
        ▼
 src/providers/transport.ts  streamHttp()  ← Channel<NetEvent>, AbortSignal → net_cancel
        │ invoke("net_stream")
        ▼
 src-tauri/src/net.rs  ── secrets.rs (keyring, origin-bound key injection)
        │ shared reqwest::Client, SSE/NDJSON framing, idle timeout
        ▼
 Provider HTTPS / localhost
```

### 3.1 File layout

```
src/
  providers/
    types.ts            all interfaces below
    registry.ts         PROVIDER_DEFS, provider instances, parseModelRef/formatModelRef, getAdapter()
    transport.ts        streamHttp(), fetchJson(): Tauri invoke + Channel wrapper
    keys.ts             setKey/deleteKey/keyStatus wrappers (secret_* commands), migration from localStorage
    canonical.ts        buildChatRequest(): conversation + ParamState → ChatRequest; collectParams()
    toolschema.ts       JSON-Schema sanitising per dialect (Gemini/Anthropic/strict modes), tool-id remapping
    reasoning.ts        reasoning_details helpers: format tags, filterForDialect(), think-tag splitter
    catalog.ts          loadCatalog(), mergeCatalogs(), enrichFromOpenRouter(), family keys, idb cache (SWR)
    pricing.ts          normalisePricing(), estimateCost()
    run.ts              runModel(), runUtility() (titles/compaction), withRetry()
    dialects/
      openai-chat.ts
      openai-responses.ts
      anthropic.ts
      gemini.ts         (phase 4)
      ollama.ts         (optional, NDJSON native)
    defs/
      openrouter.ts  openai.ts  anthropic.ts  google.ts  xai.ts  groq.ts  deepseek.ts
      mistral.ts  together.ts  fireworks.ts  cerebras.ts  ollama.ts  lmstudio.ts  custom.ts
  api.ts                shrinks to a re-export shim, then removed (OpenRouter specifics → defs/openrouter.ts)
  params.ts             + scope/canonical on ParamSpec, new provider groups; buildBody() → collectParams()
  types.ts              ModelInfo/MessageStats/ToolCall/Settings/Conversation extensions (§4.6)
  components/
    ProviderSettings.tsx   new Settings tab
    ModelPicker.tsx        unified picker (§7)
src-tauri/src/
  net.rs                streaming proxy
  secrets.rs            Credential Manager storage
  lib.rs                register commands + manage(NetState)
```

---

## 4. TypeScript interfaces (`src/providers/types.ts`)

### 4.1 Identity and references

```ts
/** Lowercase slug, [a-z0-9-]{1,32}. Never contains "/" or ":". */
export type ProviderId = string;
/** "<providerId>:<modelId>". Split on the FIRST colon only: modelId may contain ":" (OpenRouter ":free"). */
export type ModelRef = string;

export type Dialect = "openai-chat" | "openai-responses" | "anthropic" | "gemini" | "ollama";

export type ProviderKind =
  | "openrouter" | "openai" | "anthropic" | "google" | "xai" | "groq" | "deepseek" | "mistral"
  | "together" | "fireworks" | "cerebras" | "ollama" | "lmstudio"
  | "openai-compatible" | "anthropic-compatible";

export function parseModelRef(ref: string, known: (id: string) => boolean): { providerId: ProviderId; modelId: string };
//   /^([a-z0-9][a-z0-9-]{0,31}):(.+)$/ AND known(providerId) → split; otherwise { providerId: "openrouter", modelId: ref } (legacy)
export function formatModelRef(providerId: ProviderId, modelId: string): ModelRef;
```

### 4.2 Provider definition (static) and instance (user config)

```ts
export type AuthStyle =
  | { type: "bearer" }                         // Authorization: Bearer <key>
  | { type: "header"; name: string }           // x-api-key, x-goog-api-key, api-key
  | { type: "none" };

export interface ProviderDef {
  kind: ProviderKind;
  label: string;
  defaultBaseUrl: string;
  /** supported dialects, first = default; instance may override */
  dialects: Dialect[];
  /** path appended per dialect, e.g. openai-chat → "/chat/completions" */
  paths: Partial<Record<Dialect, string>>;
  auth: AuthStyle;
  keyOptional?: boolean;              // local servers, custom endpoints
  local?: boolean;                    // probe at startup (300 ms timeout)
  staticHeaders?: Record<string, string>; // anthropic-version etc.
  keyUrl?: string;                    // "Get a key" link in settings
  docsUrl?: string;
  quirks: ProviderQuirks;
  /** params shown/sent for this provider (canonical names) + provider-only spec groups */
  params: ParamSupport;
  /** pick a dialect per model (OpenAI: responses for everything; xAI: responses) */
  chooseDialect?(model: ModelInfo, cfg: ProviderConfig): Dialect;
  listModels(ctx: ProviderContext): Promise<ModelInfo[]>;
  /** credits / balance / key info for the settings card */
  account?(ctx: ProviderContext): Promise<AccountInfo | null>;
  /** OpenRouter only: per-model endpoints (routing UI) */
  endpoints?(ctx: ProviderContext, modelId: string): Promise<Endpoint[]>;
  /** last-moment wire tweaks (e.g. OpenRouter attribution headers, Groq reasoning_format) */
  finalize?(wire: WireRequest, req: ChatRequest, ctx: ProviderContext): WireRequest;
}

export interface ProviderQuirks {
  /** where reasoning text arrives in openai-chat deltas (checked in order) */
  reasoningFields?: ("reasoning" | "reasoning_content")[];
  /** parse <think>…</think> out of content (raw-mode servers) */
  thinkTags?: boolean;
  /** Mistral: content may be an array of {type:"thinking"|"text"} chunks */
  contentChunks?: boolean;
  /** DeepSeek: resend reasoning_content on prior assistant turns when tools are present */
  echoReasoningContent?: boolean;
  /** Mistral: tool_call ids must match /^[a-zA-Z0-9]{9}$/ */
  toolIdFormat?: "mistral9";
  /** name of the max-tokens field for openai-chat */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  seedField?: "seed" | "random_seed";
  /** SSE framing mode for this provider's streams */
  sse?: "lines" | "spec";
  /** provider returns usage.cost (OpenRouter); otherwise we estimate */
  returnsCost?: boolean;
  /** send stream_options.include_usage (OpenAI-compatible servers) */
  streamUsageOption?: boolean;
  /** tool results may contain images natively (anthropic, responses, gemini) */
  imageToolResults?: boolean;
}

/** Persisted in Settings.providers (localStorage). Never contains secrets. */
export interface ProviderConfig {
  id: ProviderId;                 // "openrouter", "openai", "ollama", "my-vllm", …
  kind: ProviderKind;
  label: string;
  enabled: boolean;
  baseUrl?: string;               // override defaultBaseUrl
  dialect?: Dialect;              // override
  headers?: Record<string, string>; // extra headers (replaces Settings.extraHeaders for OR)
  manualModels?: string[];        // for servers without /models
  hiddenModels?: string[];
  keyHint?: string;               // "…a1b2", mirror of secret_status for instant UI
  /** last catalog fetch error, shown on the card */
  lastError?: string;
}

export interface ProviderContext {
  cfg: ProviderConfig;
  def: ProviderDef;
  baseUrl: string;                // cfg.baseUrl ?? def.defaultBaseUrl, no trailing slash
  fetchJson<T>(path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number }): Promise<T>;
}

export interface AccountInfo {
  label?: string;
  balanceUsd?: number | null;     // DeepSeek /user/balance, OR credits remaining
  usageUsd?: number | null;
  limitUsd?: number | null;
  freeTier?: boolean;
  raw?: unknown;
}
```

### 4.3 Capabilities

```ts
export type Modality = "text" | "image" | "pdf" | "audio" | "video" | "file";

export interface ReasoningCaps {
  /** how the user controls it */
  control: "effort" | "budget" | "adaptive" | "toggle" | "fixed";
  efforts?: string[];               // e.g. ["low","medium","high","xhigh","max"]
  budget?: { min: number; max: number };
  canDisable: boolean;
  /** what comes back */
  visible: "full" | "summary" | "none";
  /** opaque state that must round-trip (signatures, encrypted content, reasoning_content) */
  roundTrip?: "signature" | "encrypted" | "reasoning_content" | null;
}

export interface ModelCaps {
  input: Modality[];
  output: Modality[];
  tools: boolean;
  toolChoice: boolean;
  parallelTools: boolean;
  reasoning: ReasoningCaps | null;
  structured: "json_schema" | "json_object" | null;
  webSearch: "native" | "plugin" | null;     // native = provider server tool; plugin = OpenRouter
  promptCaching: "auto" | "explicit" | null; // explicit = Anthropic cache_control
  contextLength?: number;
  maxOutput?: number;
  /** canonical param keys the model accepts; null = unknown → provider default set */
  params: CanonicalParam[] | null;
  /** provenance for the support tooltip */
  source: "provider" | "openrouter-match" | "override" | "default";
}
```

### 4.4 Unified `ModelInfo` (extends today's type, so OpenRouter UI code keeps working)

```ts
export interface ModelInfo {
  // ---- existing OpenRouter-shaped fields (kept; filled for OR, partially for others)
  id: string;                       // provider-native model id (NOT the ref)
  name: string;
  description?: string;
  created?: number;
  context_length?: number;
  pricing?: { prompt?: string; completion?: string; /* … unchanged … */ };
  architecture?: { input_modalities?: string[]; output_modalities?: string[]; tokenizer?: string; modality?: string };
  top_provider?: { context_length?: number | null; max_completion_tokens?: number | null; is_moderated?: boolean };
  supported_parameters?: string[];
  canonical_slug?: string;
  hugging_face_id?: string;
  // ---- new
  ref: ModelRef;                    // "anthropic:claude-sonnet-5-5"
  providerId: ProviderId;
  caps: ModelCaps;
  /** USD per 1M tokens, numbers (normalised from any pricing format) */
  price?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; request?: number; image?: number; reasoning?: number };
  /** cross-provider grouping key, e.g. "anthropic/claude-sonnet-5-5" */
  family?: string;
  /** local servers: model currently loaded in memory */
  loaded?: boolean;
  /** OpenRouter catalog entry this was enriched from */
  orMatch?: string;
}
```

### 4.5 Canonical request and parameters

```ts
export type CanonicalParam =
  | "temperature" | "topP" | "topK" | "minP" | "topA" | "frequencyPenalty" | "presencePenalty"
  | "repetitionPenalty" | "seed" | "logitBias" | "maxTokens" | "stop" | "verbosity" | "logprobs"
  | "topLogprobs" | "modalities" | "imageConfig" | "reasoning" | "responseFormat" | "tools"
  | "toolChoice" | "parallelToolCalls" | "serviceTier" | "user" | "webSearch" | "promptCache";

export interface CanonicalParams {
  temperature?: number; topP?: number; topK?: number; minP?: number; topA?: number;
  frequencyPenalty?: number; presencePenalty?: number; repetitionPenalty?: number;
  seed?: number; logitBias?: Record<string, number>;
  maxTokens?: number; stop?: string[]; verbosity?: "low" | "medium" | "high";
  logprobs?: boolean; topLogprobs?: number;
  modalities?: string[]; imageConfig?: { aspectRatio?: string; imageSize?: string };
  reasoning?: { enabled?: boolean; effort?: string; budgetTokens?: number; exclude?: boolean; display?: "summarized" | "omitted" };
  responseFormat?: { type: "json_object" } | { type: "json_schema"; name: string; schema: object; strict?: boolean };
  toolChoice?: "auto" | "none" | "required" | { name: string };
  parallelToolCalls?: boolean;
  serviceTier?: string;
  user?: string;
  webSearch?: { enabled: boolean; maxResults?: number; contextSize?: "low" | "medium" | "high" };
  promptCache?: boolean;            // Anthropic auto cache_control breakpoints (default on)
}

/** Canonical tool definition (= today's OpenAI function shape, minus the wrapper). */
export interface ToolDef { name: string; description?: string; parameters: object; strict?: boolean }

export interface ChatRequest {
  ref: ModelRef;
  providerId: ProviderId;
  modelId: string;
  model: ModelInfo | undefined;     // caps drive mapping; undefined = unknown model → provider defaults
  dialect: Dialect;
  system: string;
  messages: ChatMessage[];          // stored format, pending removed, screenshots pruned
  tools: ToolDef[];
  params: CanonicalParams;
  /** provider-scoped specs written verbatim at their path (OR provider.*, plugins, transforms, models, Anthropic betas…) */
  passthrough: Record<string, unknown>;
  /** user's free-form JSON, deep-merged into the WIRE body last (escape hatch preserved) */
  extraBody: Record<string, unknown>;
  stream: boolean;
  /** params the user enabled that this provider/model can't take: shown as "not sent" */
  dropped: { key: string; reason: string }[];
}

export interface WireRequest {
  url: string;
  method: "POST" | "GET";
  headers: Record<string, string>;  // never contains the API key
  body?: string;                    // JSON text
  framing: "sse-lines" | "sse" | "ndjson" | "none";
  auth: { providerId: ProviderId; style: AuthStyle } | null;
  /** redacted copy for the raw/debug view (data: URLs truncated) */
  debugBody: unknown;
}
```

### 4.6 Changes in `src/types.ts`

```ts
export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** opaque provider data that must round-trip (Gemini compat: extra_content.google.thought_signature) */
  extra?: Record<string, unknown>;
}

export interface MessageStats {
  // existing …
  providerId?: ProviderId;          // which provider produced this message (drives reasoning filtering)
  dialect?: Dialect;
  cacheWriteTokens?: number;
  costEstimated?: boolean;          // true when computed from catalog pricing, shown as "~$"
  rateLimit?: { remainingRequests?: number; remainingTokens?: number; resetAt?: number };
}

export interface Conversation { model: ModelRef; /* + unchanged */ }
export interface Preset { model?: ModelRef; /* … */ }

export interface Settings {
  // removed: apiKey (migrated to Credential Manager), referer/appTitle/extraHeaders move into the openrouter ProviderConfig
  providers: ProviderConfig[];
  defaultModel: ModelRef;
  favorites: ModelRef[];
  recentModels: ModelRef[];
  /** model for titles + compaction; null = use the chat's model */
  utilityModel: ModelRef | null;
  /** load OpenRouter's public catalog for metadata even if OpenRouter is disabled */
  enrichFromOpenRouter: boolean;
  // …rest unchanged
}
```

### 4.7 Adapter and streaming normalisation

```ts
export interface StreamDelta {          // unchanged contract with App.tsx
  content?: string;                     // appended
  reasoning?: string;                   // appended
  reasoningDetails?: ReasoningDetail[]; // appended (now typed)
  images?: string[];                    // appended
  toolCalls?: ToolCall[];               // replaces (full accumulated list)
  annotations?: Annotation[];           // appended
  logprobs?: TokenLogprob[];            // appended
}

export type ReasoningDetail =
  | { type: "reasoning.text"; text: string; signature?: string; format: ReasoningFormat; index?: number; id?: string }
  | { type: "reasoning.summary"; summary: string; format: ReasoningFormat; index?: number; id?: string }
  | { type: "reasoning.encrypted"; data: string; format: ReasoningFormat; index?: number; id?: string };

/** Same values OpenRouter uses where it can, plus our own. */
export type ReasoningFormat =
  | "anthropic-claude-v1" | "openai-responses-v1" | "google-gemini-v1" | "xai-responses-v1"
  | "deepseek-reasoning-content" | "openrouter" | "unknown";

export type ParserOut =
  | { delta: StreamDelta }
  | { meta: Partial<MessageStats> }
  | { status: string };                 // "processing", "searching the web…" for the UI

export interface StreamParser {
  /** one framed event: SSE data (+event name) or one NDJSON line */
  push(ev: { event?: string; data: string }): ParserOut[];
  /** end of stream: flush pending tool-call/think-tag state; throws if the stream ended mid-message */
  end(): ParserOut[];
}

export interface DialectAdapter {
  dialect: Dialect;
  buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest;
  createParser(req: ChatRequest): StreamParser;
  /** non-streaming responses (compaction, stream:false) → same outputs */
  parseResponse(json: unknown, req: ChatRequest): ParserOut[];
  parseError(status: number, body: string, headers: Record<string, string>): ProviderError;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public status: number | null,
    public code: string | null,             // "rate_limit", "overloaded", "context_length", "auth", "invalid_request", …
    public retryable: boolean,
    public retryAfterMs: number | null,
    public raw?: unknown,
  ) { super(message); }
}
```

### 4.8 Entry points used by App.tsx (`src/providers/run.ts`)

```ts
export interface RunModelArgs {
  request: ChatRequest;
  signal: AbortSignal;
  onDelta: (d: StreamDelta) => void;
  onMeta: (m: Partial<MessageStats>) => void;
  onStatus?: (s: string) => void;
}
/** Resolves with { wireRequest (redacted), responseMeta } for the raw view. Retries 429/5xx/overloaded
 *  up to 2× with backoff ONLY if nothing has been emitted yet. */
export function runModel(a: RunModelArgs): Promise<{ request: unknown; response: unknown }>;

/** Titles + compaction: non-streaming, small max tokens, uses Settings.utilityModel ?? chat model. */
export function runUtility(ref: ModelRef, system: string, messages: ChatMessage[], opts: { maxTokens: number; signal?: AbortSignal }): Promise<string>;

/** canonical.ts */
export function buildChatRequest(args: {
  ref: ModelRef; model: ModelInfo | undefined; cfg: ProviderConfig; def: ProviderDef;
  system: string; messages: ChatMessage[]; params: ParamState; harnessTools: ToolDef[];
}): ChatRequest;
export function collectParams(state: ParamState, kind: ProviderKind, model: ModelInfo | undefined):
  { params: CanonicalParams; passthrough: Record<string, unknown>; extraBody: Record<string, unknown>; tools: ToolDef[]; dropped: ChatRequest["dropped"] };
```

`App.tsx` impact:
- `buildRequestBody` returns a `ChatRequest` instead of a body. Agent, MCP and computer tools are already OpenAI function objects. They unwrap to `ToolDef`.
- `generateOnce` calls `runModel` with the same accumulator code.
- `generateTitle` and compaction move to `runUtility`.
- `fetchModels`/`fetchProviders`/`fetchEndpoints` are replaced by `catalog.ts`. `fetchProviders`/`fetchEndpoints` stay OpenRouter-only.

---

## 5. Dialect adapters: request mapping and stream normalisation

### 5.1 Canonical → wire parameter mapping

Legend: ✓ sent as-is; name = renamed; – dropped (listed under "not sent"); ~ model-dependent (gated by `caps.params` when known).

| Canonical | openai-chat (OR/OpenAI/compat) | openai-responses | anthropic | gemini native | Notes |
|---|---|---|---|---|---|
| temperature | ✓ (OpenAI reasoning models: –) | ✓ ~ | ✓ (0–1, clamp) ~ | `generationConfig.temperature` | Anthropic: some models reject temperature+top_p together, so send only the one the user changed last |
| topP | ✓ | ✓ ~ | `top_p` ~ | `topP` | |
| topK | OR, Together, Fireworks, LM Studio, Ollama: ✓; others – | – | `top_k` | `topK` | |
| minP / topA / repetitionPenalty | OR, Together, Fireworks, LM Studio ✓; else – | – | – | – | |
| frequency/presencePenalty | ✓ (DeepSeek thinking: ignored) | – | – | `frequencyPenalty`/`presencePenalty` ~ | |
| seed | `seed` / Mistral `random_seed` | – | – | `seed` | |
| logitBias | OpenAI, OR ✓; else – | – | – | – | |
| maxTokens | `max_tokens` or `max_completion_tokens` (quirk) | `max_output_tokens` | `max_tokens` **(required; default `min(caps.maxOutput, 32000)`)** | `maxOutputTokens` | |
| stop | ✓ | – (unsupported) | `stop_sequences` | `stopSequences` | |
| verbosity | OpenAI/OR ✓ | `text.verbosity` | – | – | |
| logprobs/topLogprobs | ✓ where supported | `include:["message.output_text.logprobs"]`, `top_logprobs` | – | `responseLogprobs`/`logprobs` | |
| reasoning | OR: `reasoning{…}`; OpenAI/Groq/Cerebras/Gemini-compat/Mistral: `reasoning_effort`; DeepSeek: `thinking{type}` + `reasoning_effort`; Groq: + `reasoning_format:"parsed"`; Ollama: `think` / `reasoning_effort` | `reasoning:{effort, summary:"auto"}` + `include:["reasoning.encrypted_content"]`, `store:false` | adaptive models: `thinking:{type:"adaptive", display}` + `output_config.effort`; legacy: `thinking:{type:"enabled", budget_tokens}`; off: omit | `thinkingConfig:{thinkingLevel \| thinkingBudget, includeThoughts:true}` | Effort list in the UI comes from `caps.reasoning.efforts`, and unknown values are clamped to the nearest allowed one |
| responseFormat | ✓ (`json_schema` where supported, DeepSeek `json_object` only) | `text.format` | `output_config.format` (json_schema). Verify against the current docs at implementation time | `responseMimeType` + `responseJsonSchema` | |
| tools | `tools:[{type:"function",function}]` | `tools:[{type:"function",name,description,parameters,strict}]` | `tools:[{name,description,input_schema}]` | `tools:[{functionDeclarations:[…]}]` | Schemas pass through `toolschema.ts` (strip `$schema`, inline `$ref`, Gemini-unsafe keywords) |
| toolChoice | ✓ | ✓ (`{type:"function",name}`) | `{type:"auto"\|"any"\|"tool",name}`; none → omit tools | `toolConfig.functionCallingConfig{mode,allowedFunctionNames}` | |
| parallelToolCalls | ✓ | ✓ | `tool_choice.disable_parallel_tool_use = !v` | – | |
| serviceTier | OpenAI/OR/Groq ✓ | ✓ | `service_tier` (`auto`/`standard_only`) | – | |
| user | `user` (OpenAI: `safety_identifier`) | `safety_identifier` | `metadata.user_id` | – | |
| webSearch | OR: `plugins:[{id:"web"}]`; others – | `tools:[{type:"web_search"}]` (OpenAI, xAI) | server tool `web_search_*` (version string configurable) | `tools:[{googleSearch:{}}]` | Citations normalise to `Annotation{type:"url_citation"}` |
| promptCache | OR passes through Anthropic `cache_control` | `prompt_cache_key` = conv id | auto `cache_control:{type:"ephemeral"}` on last system block, last tool, last 2 user turns (≤4 breakpoints) | `cached_content` (manual, advanced) | Big cost/latency win for agent loops |
| stream usage | `stream_options:{include_usage:true}` (non-OR, quirk) | built in | built in | built in | |

Passthrough (written verbatim, OpenRouter only): `provider.*`, `max_price`, `plugins`, `$suffix`, `models`, `transforms`, `usage.include`, `debug`.
Anthropic-only passthrough: `anthropic-beta` header list, `thinking.display`. Ollama-only (native dialect): `options.num_ctx`, `keep_alive`.

### 5.2 History conversion (`ChatMessage[]` → wire)

Shared rules, implemented in `canonical.ts` and applied before the adapter runs:
- Filter `pending` messages. Drop empty assistant error messages (today's behaviour).
- Pair every tool call with a result, using the existing `pairToolResults` logic made dialect-neutral. Unanswered calls get a synthetic "cancelled" result.
- Reasoning: `reasoning.filterForDialect(msg, req)` keeps a message's `reasoningDetails` only if
  `msg.stats.providerId === req.providerId`, or if the format is one the target accepts (OpenRouter accepts all of its own formats).
  Plain `reasoning` text is never resent as an assistant prefix, except that DeepSeek with tools requires `reasoning_content`.

| | openai-chat | openai-responses | anthropic | gemini native |
|---|---|---|---|---|
| system | `{role:"system"}` first | `instructions` | top-level `system:[{type:"text",text,cache_control?}]` | `systemInstruction.parts` |
| user text + text files | string / `text` part | `input_text` | `text` block | `text` part |
| image attachment | `image_url` (data URL) | `input_image` `image_url` | `image` `source:{type:"base64",media_type,data}` | `inlineData{mimeType,data}` |
| PDF | OR: `file` part; OpenAI: `file{filename,file_data}`; others: extract text via existing `docs.rs` and inline it (drop note) | `input_file{filename,file_data}` | `document` `source:{type:"base64",media_type:"application/pdf"}` | `inlineData application/pdf` |
| audio | `input_audio` (OR/OpenAI audio models); else drop | `input_audio` ~ | drop + note | `inlineData audio/*` |
| assistant | `content`, `tool_calls` (+ `extra_content` from `ToolCall.extra`), OR: `reasoning_details`; DeepSeek: `reasoning_content` | items: reasoning item (`encrypted_content`, `id`) → `message` → `function_call{call_id,name,arguments}` | `content:[thinking{thinking,signature} \| redacted_thinking{data}, text, tool_use{id,name,input}]` (thinking first, unmodified) | `role:"model"`, parts incl. `thought:true`, `functionCall`, with `thoughtSignature` kept on the same part |
| tool result | `{role:"tool",tool_call_id,content}`; images → follow-up user message (today's `flushImages`) | `function_call_output{call_id, output}` (string or `input_text`/`input_image` array) | merged into ONE user message: `tool_result{tool_use_id, content:[text,image], is_error}` | `role:"user"` `functionResponse{name,response:{content}}` (+ inline image parts) |
| alternation | free | free | consecutive same-role messages merged; first message must be user | merge same role |
| tool ids | as stored | as stored | as stored (`toolu_…`; foreign ids are fine) | names, not ids; synthesise ids on parse |
| Mistral | ids remapped through a stable 9-char hash map per request | | | |

`toolStatus === "error" | "denied" | "cancelled"` → Anthropic `is_error: true`; elsewhere prefixed text.

### 5.3 Stream normalisation per dialect

**openai-chat** (generalised version of today's parser):
- `choices[0].delta.content`: if it is a string, emit `content`. If it is an array (Mistral), emit `thinking` chunks → `reasoning` and `text` chunks → `content`.
- Reasoning text comes from the first non-empty field in `quirks.reasoningFields` (`reasoning`, `reasoning_content`). For DeepSeek it is also kept in a hidden accumulator, `reasoningDetails:[{type:"reasoning.text", format:"deepseek-reasoning-content"}]`, so it can be echoed back later.
- `delta.reasoning_details[]` is passed through. OR has already tagged the formats.
- `thinkTags` quirk: an incremental `<think>`/`</think>` splitter that handles tags split across chunks.
- `tool_calls[]` accumulate by `index`, as today. `extra_content` is kept on `ToolCall.extra` (Gemini compat thought signatures).
- `usage` → meta. `prompt_tokens_details.cached_tokens`, `completion_tokens_details.reasoning_tokens` and `cost` (OR) are read. Groq's `x_groq.usage` is a fallback.
- `finish_reason` passes through. `error` objects inside the stream throw a `ProviderError`. Comment lines (`: OPENROUTER PROCESSING`) → `status`.

**openai-responses** (all events carry `type`; SSE `event:` name equals `type`):

| event | output |
|---|---|
| `response.created` | meta `generationId`, `model` |
| `response.output_item.added` (`function_call`) | start tool call `{id: call_id, name}` at `output_index` |
| `response.function_call_arguments.delta` | append `delta` to that call → `toolCalls` (full list) |
| `response.output_text.delta` | `content` |
| `response.reasoning_summary_text.delta` | `reasoning` (insert `\n\n` between summary parts) |
| `response.reasoning_text.delta` (open-weight / LM Studio) | `reasoning` |
| `response.output_text.annotation.added` | `annotations` (`url_citation`) |
| `response.output_item.done` (`reasoning` with `encrypted_content`) | `reasoningDetails:[{type:"reasoning.encrypted", data, id, format:"openai-responses-v1"\|"xai-responses-v1"}]` |
| `response.web_search_call.*` | `status: "Searching the web…"` |
| `response.completed` | meta usage (`input_tokens`, `output_tokens`, `*_details.cached_tokens/reasoning_tokens`), `finishReason:"stop"` (or `tool_calls` if any) |
| `response.incomplete` | `finishReason:"length"` (`incomplete_details.reason`) |
| `response.failed`, `error` | throw `ProviderError` |

**anthropic**:

| event | output |
|---|---|
| `message_start` | meta `model`, `generationId`, initial usage (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) |
| `content_block_start` `tool_use` / `server_tool_use` | new tool call `{id, name, arguments:""}` (server tools → `status`, not executed locally) |
| `content_block_start` `redacted_thinking` | `reasoningDetails:[{type:"reasoning.encrypted", data, format:"anthropic-claude-v1"}]` |
| `content_block_start` `web_search_tool_result` | `annotations` from results |
| `content_block_delta` `text_delta` | `content` |
| `content_block_delta` `thinking_delta` | `reasoning` + accumulate block text |
| `content_block_delta` `signature_delta` | attach signature to the current thinking block |
| `content_block_delta` `input_json_delta` | append `partial_json` → `toolCalls` |
| `content_block_delta` `citations_delta` | `annotations` |
| `content_block_stop` (thinking) | emit `reasoningDetails:[{type:"reasoning.text", text, signature, format:"anthropic-claude-v1", index}]` |
| `message_delta` | `stop_reason` → `end_turn/stop_sequence→stop`, `tool_use→tool_calls`, `max_tokens→length`, `refusal→content_filter`, `pause_turn` → re-request automatically (server tools); `usage.output_tokens`, `output_tokens_details.thinking_tokens` → `reasoningTokens` |
| `ping` | ignore |
| `error` (e.g. `overloaded_error`) | throw retryable `ProviderError` |

Usage normalisation: `promptTokens = input_tokens + cache_read + cache_creation` (matches OpenRouter semantics where prompt includes cached), `cachedTokens = cache_read`, `cacheWriteTokens = cache_creation`.

**gemini native** (each SSE `data` is a full `GenerateContentResponse` delta):
- `candidates[0].content.parts[]`:
  - `text` with `thought:true` → `reasoning`; `text` otherwise → `content`.
  - `functionCall{name,args,id?}` → complete tool call. `arguments = JSON.stringify(args)` and `id = id ?? "call_" + n`.
  - A part's `thoughtSignature` goes on that tool call's `extra.thoughtSignature`, or on a `reasoning.encrypted` detail (`google-gemini-v1`) when there is no call.
  - `inlineData` image → `images` as a data URL.
- `groundingMetadata.groundingChunks` → `annotations`.
- `usageMetadata` (`promptTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`, `cachedContentTokenCount`) → meta.
- `finishReason` maps as follows: `STOP→stop`, `MAX_TOKENS→length`, `SAFETY/RECITATION→content_filter`, and → `tool_calls` if any calls were made.

**ollama native** (NDJSON, optional): each line `{message:{content, thinking, tool_calls}, done, prompt_eval_count, eval_count}`.

### 5.4 Errors and retries

`parseError` normalises errors to `ProviderError.code`:
- OpenAI/OR `error.code`/`type`.
- Anthropic `error.type`: `overloaded_error` (HTTP 529), `rate_limit_error`, `invalid_request_error`.
- Gemini `error.status`: `RESOURCE_EXHAUSTED`, `INVALID_ARGUMENT`.

Messages that mean the context is too long map to `context_length`, so the UI can offer "Compact and retry".
`run.ts` retries `retryable` errors (429, 5xx, 529, network resets) up to 2 times with `retry-after` or exponential backoff 1 s → 4 s.
It only retries **before the first delta**. After the first delta it surfaces the error with partial content kept, as today.

---

## 6. Rust streaming proxy (`src-tauri/src/net.rs`)

Why a custom proxy and not `tauri-plugin-http`?
- The plugin's fetch still puts the key in JS and does not parse SSE.
- It needs URL scope configuration for every user-added endpoint.
- It cannot bind keys to origins.

The custom proxy adds only a little code on top of the reqwest dependency the app already has (reqwest 0.12.28 in the lock).

### 6.1 Cargo changes

```toml
reqwest = { version = "0.12", default-features = false, features = ["native-tls", "gzip", "brotli", "http2"] }
# Response::chunk() is enough: no "stream" feature or futures-util needed.

[target.'cfg(windows)'.dependencies]
keyring = { version = "=3.6.3", features = ["windows-native"] }   # MSRV 1.75; uses windows-sys 0.60 (already in Cargo.lock)
# Later, for macOS/Linux builds add "apple-native" / "linux-native" (or sync-secret-service) in matching target sections.
# Do NOT take keyring 4.x yet: it moved to the keyring-core store model and 4.1.3 was yanked.
```

### 6.2 Types and commands

```rust
// src-tauri/src/net.rs
use std::{collections::HashMap, sync::{Mutex, OnceLock}, time::Duration};
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, State};

#[derive(Default)]
pub struct NetState { cancels: Mutex<HashMap<u64, tokio::sync::oneshot::Sender<()>>> }

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum Framing { Sse, SseLines, Ndjson, None }

#[derive(Deserialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AuthStyle { Bearer, Header { name: String }, None }

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AuthSpec { pub provider_id: String, pub style: AuthStyle }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetRequest {
    pub id: u64,
    pub method: String,                 // "GET" | "POST"
    pub url: String,                    // http(s) only
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    pub auth: Option<AuthSpec>,
    pub framing: Framing,
    pub idle_timeout_ms: Option<u64>,   // default 300_000 (reasoning models can pause a long time; OR sends keep-alive comments)
    pub connect_timeout_ms: Option<u64>,// default 15_000
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SseEvent { #[serde(skip_serializing_if = "Option::is_none")] pub event: Option<String>, pub data: String }

#[derive(Serialize, Clone)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum NetEvent {
    /// response headers arrived (status may be non-2xx; then Error follows)
    Open { status: u16, headers: Vec<(String, String)> },
    /// every complete event decoded from ONE network chunk (natural batching, ~1 IPC message per chunk)
    Events { events: Vec<SseEvent> },
    /// SSE comment lines (": OPENROUTER PROCESSING") so the UI can show "processing…"
    Comment { text: String },
    /// non-2xx: body (capped at 256 KB) for the adapter's parseError; retry_after_ms from header
    Error { status: Option<u16>, message: String, body: Option<String>, retry_after_ms: Option<u64> },
    Cancelled,
    /// always the last message on success
    End { bytes: u64 },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetResponse { pub status: u16, pub headers: Vec<(String, String)>, pub body: String }

/// Streaming request. Resolves after End/Error/Cancelled has been sent on `on_event`.
#[tauri::command]
pub async fn net_stream(state: State<'_, NetState>, req: NetRequest, on_event: Channel<NetEvent>) -> Result<(), String>;

/// Buffered request for catalogs, account info, non-streaming completions (body capped at 32 MB).
#[tauri::command]
pub async fn net_fetch(req: NetRequest) -> Result<NetResponse, String>;

/// Cancel an in-flight net_stream (drops the connection). Returns false if already finished.
#[tauri::command]
pub fn net_cancel(state: State<'_, NetState>, id: u64) -> bool;

/// Probe local servers (Ollama, LM Studio): GET with a 400 ms timeout, no auth.
#[tauri::command]
pub async fn net_probe(urls: Vec<String>) -> Vec<bool>;

pub(crate) fn client() -> &'static reqwest::Client; // OnceLock; shared with procs::fetch_url and mcp.rs HTTP
```

### 6.3 Core loop (sketch)

```rust
pub async fn net_stream(state: State<'_, NetState>, req: NetRequest, on_event: Channel<NetEvent>) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    state.cancels.lock().unwrap().insert(req.id, tx);
    let id = req.id;
    let res = tokio::select! {
        r = run_stream(req, &on_event) => r,
        _ = rx => { let _ = on_event.send(NetEvent::Cancelled); Ok(()) }   // dropping run_stream drops the response → TCP closed
    };
    state.cancels.lock().unwrap().remove(&id);
    if let Err(e) = &res { let _ = on_event.send(NetEvent::Error { status: None, message: e.clone(), body: None, retry_after_ms: None }); }
    Ok(())
}

async fn run_stream(req: NetRequest, ch: &Channel<NetEvent>) -> Result<(), String> {
    let builder = build(&req)?;                        // method/url/headers/body + secrets::auth_header(&req) (origin-checked)
    let mut resp = builder.send().await.map_err(describe_reqwest_err)?;
    let status = resp.status().as_u16();
    ch.send(NetEvent::Open { status, headers: pick_headers(resp.headers()) }).map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        let retry = retry_after(resp.headers());
        let body = read_capped(&mut resp, 256 * 1024).await;
        ch.send(NetEvent::Error { status: Some(status), message: format!("HTTP {status}"), body: Some(body), retry_after_ms: retry }).ok();
        return Ok(());
    }
    let idle = Duration::from_millis(req.idle_timeout_ms.unwrap_or(300_000));
    let mut framer = Framer::new(req.framing);
    let mut total = 0u64;
    loop {
        let chunk = tokio::time::timeout(idle, resp.chunk()).await
            .map_err(|_| format!("No data from the server for {}s", idle.as_secs()))?
            .map_err(|e| format!("Stream interrupted: {e}"))?;
        let Some(bytes) = chunk else { break };
        total += bytes.len() as u64;
        let out = framer.push(&bytes);                 // Vec<SseEvent>, Vec<String> comments
        for c in out.comments { ch.send(NetEvent::Comment { text: c }).ok(); }
        if !out.events.is_empty() { ch.send(NetEvent::Events { events: out.events }).map_err(|e| e.to_string())?; }
    }
    let tail = framer.finish();
    if !tail.is_empty() { ch.send(NetEvent::Events { events: tail }).ok(); }
    ch.send(NetEvent::End { bytes: total }).map_err(|e| e.to_string())
}
```

`Framer` rules:
- It keeps a `Vec<u8>` buffer and decodes **only complete lines** (split at `\n`, strip a trailing `\r`). A UTF-8 sequence therefore can never be split; this is the fix for the `mcp.rs` bug.
- `Sse`: implements the spec. `event:`/`data:`/`id:` fields; consecutive `data:` lines join with `\n`; dispatch on a blank line; lines starting with `:` are comments.
- `SseLines`: dispatches each `data:` line immediately. This matches the current JS parser and is robust against OpenAI-compatible servers that omit blank lines. `data: [DONE]` is dropped in Rust.
- `Ndjson`: each non-empty line is one event with `data = line`.
- `None` (net_fetch): no framing.

Data payloads stay **strings**. JSON parsing happens once, in the TS adapter, rather than parse in Rust → re-serialise → parse in JS.

Large request bodies (base64 images/PDFs): a JSON `invoke` argument of several MB is fine on Windows.
If profiling shows a cost, add `net_put_body` (raw `InvokeBody::Raw` bytes → body id) and pass `bodyId` instead of `body`.

### 6.4 TS transport (`src/providers/transport.ts`)

```ts
import { Channel, invoke } from "@tauri-apps/api/core";

export interface NetEvents { onOpen?(status: number, headers: Record<string, string>): void; onEvents(evs: { event?: string; data: string }[]): void; onComment?(text: string): void }

/** Streams a WireRequest. Resolves on End; rejects with ProviderError on Error, DOMException("AbortError") on abort. */
export function streamHttp(w: WireRequest, signal: AbortSignal, h: NetEvents, parseError: DialectAdapter["parseError"]): Promise<void>;
/** Buffered request; throws ProviderError for non-2xx. */
export function fetchHttp(w: WireRequest, signal?: AbortSignal): Promise<{ status: number; headers: Record<string, string>; body: string }>;
```

Implementation notes:
- Allocate ids with a monotonically increasing counter.
- `signal.addEventListener("abort", () => invoke("net_cancel", { id }))`.
- Exceptions thrown by the parser inside `onmessage` are caught, stored, and cause an `invoke("net_cancel")`. The promise then rejects with that error when the terminal event arrives.
- **Settle on the terminal Channel message, not on the `invoke` promise.** Tauri Channel messages can arrive after the command's promise resolves.
- The 33 ms React flush in `generateOnce` stays. Rust batching per chunk already cuts IPC messages for fast providers (Groq/Cerebras at 1000+ tok/s) by 5–20×.

### 6.5 Security model

- The webview has `csp: null` and could already `fetch` anywhere, so a generic proxy adds no new exfiltration path *except for keys*. Keys are protected as follows:
  - Rust injects a key only when `origin(req.url) == stored_origin(provider_id)`.
  - Any user `Authorization` / `x-api-key` / `x-goog-api-key` header is stripped when `auth` is set.
- Redirects: use `reqwest::redirect::Policy::custom` and strip auth headers on cross-origin hops. reqwest already removes `Authorization` cross-host, but custom auth header names need the same treatment.
- Only `http`/`https` schemes are allowed. `http` is accepted for any host because local servers need it. The UI shows an "unencrypted" badge for non-loopback `http`.
- Logging: never log headers or bodies. Error bodies returned to the UI come from the provider, not from us.

---

## 7. Key storage (`src-tauri/src/secrets.rs` + `src/providers/keys.ts`)

| Option | Pros | Cons |
|---|---|---|
| localStorage (today) | trivial | plaintext in WebView2 profile LevelDB (`%LOCALAPPDATA%\dev.routerchat.desktop\EBWebView`), readable by any script in the page and any local process, included in profile backups |
| Stronghold / encrypted file | cross-platform | needs a password, or a key that is itself stored somewhere |
| **Windows Credential Manager via `keyring` 3.6.3** | DPAPI-protected per Windows user, survives app reinstall/data wipe, visible and revocable in Control Panel, no password prompt | per-entry blob limit 2560 bytes (keys are far below); Windows store does not serialise concurrent calls, so we guard with a `Mutex` and cache in memory |

**Decision: Credential Manager**, with a plaintext-file fallback in `app_config_dir/secrets.json` (labelled "Not protected" in the UI) used only if the keyring call fails.

```rust
// service = "dev.routerchat.desktop", user/target = "provider:<id>"
// stored secret = JSON {"v":1,"origin":"https://api.anthropic.com","key":"sk-ant-…"}
#[derive(Serialize)] #[serde(rename_all = "camelCase")]
pub struct SecretStatus { pub provider_id: String, pub present: bool, pub hint: Option<String>, pub origin: Option<String>, pub backend: &'static str }

#[tauri::command] pub async fn secret_set(provider_id: String, origin: String, key: String) -> Result<SecretStatus, String>;
#[tauri::command] pub async fn secret_delete(provider_id: String) -> Result<(), String>;
#[tauri::command] pub async fn secret_status(provider_ids: Vec<String>) -> Result<Vec<SecretStatus>, String>;
/// Re-bind after the user changes the base URL. The UI asks for confirmation first.
#[tauri::command] pub async fn secret_rebind(provider_id: String, origin: String) -> Result<SecretStatus, String>;

/// net.rs: Some((header_name, value)) when a key exists AND origin matches; Err if origin mismatch (clear message)
pub(crate) fn auth_header(auth: &AuthSpec, url: &reqwest::Url) -> Result<Option<(String, String)>, String>;
```

Implementation details:
- The in-memory cache is `RwLock<HashMap<String, Secret>>`, filled on first use.
- Keyring calls run in `tokio::task::spawn_blocking`.

Migration (first launch of v0.4), in `keys.ts: migrateLegacyKey()`:
1. If `settings.apiKey` is set, call `secret_set("openrouter", "https://openrouter.ai", apiKey)`.
2. If that succeeds, set `settings.apiKey = ""` and save.
3. On failure, keep the key and show a banner.

UI behaviour:
- Key fields are write-only. They show `•••• a1b2` with **Replace** and **Remove** buttons.
- **Test** calls `def.account()` or `listModels()`.
- Keys are never shown again and never put in exported settings or presets.

---

## 8. Model catalogs and merging (`src/providers/catalog.ts`)

```ts
export interface CatalogState {
  models: ModelInfo[];                         // merged, all enabled providers
  byRef: Map<ModelRef, ModelInfo>;
  families: Map<string, ModelRef[]>;           // family → refs across providers
  status: Record<ProviderId, { loading: boolean; error?: string; fetchedAt?: number; count: number }>;
  orIndex: OrIndex | null;                     // OpenRouter catalog for enrichment
}
export function loadCatalog(providers: ProviderConfig[], opts: { force?: boolean; enrich: boolean }, onUpdate: (s: CatalogState) => void): Promise<void>;
export function enrichFromOpenRouter(m: ModelInfo, kind: ProviderKind, or: OrIndex): ModelInfo;
export function familyKey(kind: ProviderKind, modelId: string): string;
```

- **Fetching**: all enabled providers load in parallel with `Promise.allSettled`. One provider failing never blocks the others; the error appears on its card and in the picker's provider header.
- **Caching**: results go to idb under `catalog:<providerId>` with `fetchedAt`, using stale-while-revalidate. The UI renders the cached list instantly, refreshes in the background, then swaps the list in. TTL is 6 h for cloud providers and 20 s for local ones; local lists are also refreshed when the picker opens.
- **Normalisation**: each `def.listModels` returns `ModelInfo` with `caps`. Sources:
  - OpenRouter uses `supported_parameters` + architecture (today's data).
  - Mistral `/models` has `capabilities{completion_chat,function_calling,vision,…}` + `max_context_length`.
  - Gemini native `/models` has `inputTokenLimit/outputTokenLimit/thinking`.
  - Ollama `/api/show` returns `capabilities`. Call it lazily per model, cache it, and keep the concurrency at ≤4.
  - LM Studio native models endpoint gives type/vlm, `max_context_length` and loaded state.
  - Anthropic `/v1/models`: use limits/capabilities if returned.
  - Others return ids only.
- **Enrichment**: if `caps.source` is weak (id-only), match to the OpenRouter catalog:
  1. Vendor prefix map: `openai→openai/`, `anthropic→anthropic/`, `google→google/`, `xai→x-ai/`, `deepseek→deepseek/`, `mistral→mistralai/`.
  2. Normalise both sides: lowercase; strip `models/`, `accounts/*/models/`, `-latest`, date suffixes (`-20250514`, `-2506`); `.`→`-`. Compare.
  3. For hosts of open-weight models (Together, Fireworks, Groq, Cerebras), also match OR's `hugging_face_id`.
  4. Static overrides (`defs/*.ts: overrides`) fix known mismatches and set reasoning control style. Example: which Claude models need `adaptive` and which take `budget_tokens`. Source of truth is Anthropic's model table; default to adaptive for unknown new Claude ids.

  From the match, copy `context_length`, `pricing` → `price` and modalities. Copy `supported_parameters` → `caps.params` and **intersect it with the provider's `ParamSupport`**, because OR lists params across many hosts. Set `caps.source = "openrouter-match"`.
- **Unknown models** (custom endpoints, manual ids): use `caps.params = null` → provider default param set. Tools are assumed to be supported. Show an "unknown capabilities" hint.
- `familyKey` = the matched OR id, or `kind/normalisedId`. It groups "Claude Sonnet 5.5 via Anthropic | OpenRouter" and "gpt-oss-120b via Groq | Cerebras | OpenRouter | Ollama".
- **Pricing**: `pricing.ts: normalisePricing()` converts OR strings (USD/token) → USD/1M numbers. `estimateCost(stats, price)` computes `(prompt − cached − cacheWrite)·in + cached·cacheRead + cacheWrite·cacheWritePrice + completion·out` when the provider gives no `cost`, and sets `costEstimated: true`, which the UI shows with a "~" prefix. Local providers cost $0.

---

## 9. UI adaptation

### 9.1 Settings ▸ Providers (new tab, `ProviderSettings.tsx`)

The tab is a list of provider cards, in this order: connected first, then local (auto-detected), then available.
Each card has:
- the provider name and an enable toggle
- a status dot: OK / no key / error / offline (local)
- a write-only key field with Test, Remove and a "Get a key ↗" link
- the balance/credits line where `account()` exists (OpenRouter credits and key limits, DeepSeek balance)
- the model count and "Refresh models"
- an **Advanced** disclosure with: base URL, dialect (when more than one), extra headers JSON, and the manual model list. OpenRouter also gets its attribution fields (Referer/Title), moved here from general settings.

"**+ Add endpoint**" offers three templates:
- OpenAI-compatible: vLLM, llama.cpp server, Jan, LocalAI, Azure-style gateways, LiteLLM.
- Anthropic-compatible.
- One of the built-in vendors as a second instance, for example a work OpenAI key.

First-run onboarding: "Paste an OpenRouter key (one key, 300+ models) **or** connect providers directly". Local servers that are detected appear automatically with a "Use" button. This is the first impression, so keep it to one screen.

### 9.2 Unified model picker

- Search covers all providers. Index: `name + id + provider label + family`, lowercase, built once per catalog change. The list is virtualised by fixed row height because OR alone has 300+ models.
- Left rail or top chips filter by provider: **All · Favorites · Recent · OpenRouter · Anthropic · OpenAI · Local ·…**, each with a count. Providers in an error state show inline "Fix" (opens their card).
- Capability filters are the existing ones (Tools, Reasoning, Vision, Structured, Free…), now computed from `caps`.
- **Family rows**: one row per family, showing name, context, cheapest price and tags. "via" chips (`Anthropic` `OpenRouter`) select the route, and the last-used route is remembered per family. The row's main click uses that route. A setting, "Prefer direct provider when available", controls the default.
- Each row shows a provider badge (monogram, no third-party logos needed), context, $in/$out per 1M (or "local"), and tags: reasoning, tools, vision, image-out.
- Keyboard: ↑↓ Enter, and `Ctrl+K` from anywhere. Typing `anthropic:` scopes the search to that provider.
- Models from a provider without a key are not listed. A footer offers "Connect more providers…".

### 9.3 Parameters panel and quick controls

- `ParamSpec` additions:
  ```ts
  scope?: ProviderKind[];          // undefined = common (shown if supported); ["openrouter"] = OR-only
  canonical?: CanonicalParam;      // feeds CanonicalParams; specs without canonical are passthrough at `path`
  ```
- New groups: **Anthropic** (prompt caching (default on), thinking display, beta headers, web search tool version), **Google** (safety settings JSON, cached content), **Local** (Ollama `num_ctx`, `keep_alive`; native dialect only), **Groq** (`reasoning_format`).
- Group visibility: a group is shown when any spec has no scope or includes the current provider kind. The existing OR groups are scoped to `["openrouter"]`: Provider Routing, Max Price, Plugins & Web except the canonical `webSearch`, the OpenRouter group, and Fallback models. **They disappear for other providers.**
- Header line: "Sending to **Anthropic** · claude-sonnet-5-5 · dialect: Messages". Below it, a "Not sent: top_k, min_p" chip list from `ChatRequest.dropped`, with tooltips giving the reason.
- `supportFor()` order of precedence: OR endpoints, then `model.caps.params`, then provider `ParamSupport`, then unknown.
- **QuickControls**:
  - The effort selector uses `caps.reasoning`. Effort-style models get the provider's effort list. Budget-style models get a token slider. Toggle-style models (DeepSeek, Qwen hybrids) get On/Off. Fixed models get no control.
  - The web-search pill appears when `caps.webSearch` is set.
  - `ParamState` values are shared across providers. Switching provider keeps the values and only changes what is sent, so nothing is lost.
- The **raw request preview** (existing `onPreview`) shows the WireRequest's `debugBody` and headers with the auth header shown as `<from Credential Manager>`.

---

## 10. Rollout plan

| Phase | Scope | Exit criteria |
|---|---|---|
| P1 Transport + keys | `net.rs`, `secrets.rs`, `transport.ts`, `keys.ts`; OpenRouter moved onto the proxy; ModelRef with legacy parsing; key migration | All existing OpenRouter features work unchanged; key no longer in localStorage; abort and errors work; framer unit tests pass |
| P2 openai-chat family | `registry`, `canonical`, `catalog`, unified picker, ProviderSettings; defs: openai (chat), groq, deepseek, mistral, together, fireworks, cerebras, xai (chat temporarily), google (compat), ollama, lmstudio, custom | Agent loop with tools runs on Groq, DeepSeek (thinking + tools), Ollama and a custom vLLM; params panel hides OR groups |
| P3 Anthropic native | `dialects/anthropic.ts`: adaptive/legacy thinking, signatures round-trip, tool_result images (removes the image-after-tool hack), PDFs, auto prompt caching, server web search, 529 retry | Multi-step agent run with thinking + screenshots on Claude direct; cache hits visible in stats |
| P4 Responses + Gemini native | `openai-responses.ts` (OpenAI default, xAI default, LM Studio option); `gemini.ts` (thought signatures, image output, grounding) | Reasoning summaries visible for OpenAI; encrypted reasoning carried across tool calls; Gemini 3 tool loops without signature errors |
| P5 Polish | `utilityModel`, cost estimation, rate-limit display, per-provider balance, Ollama native, family routing preference | |

Each phase leaves the app shippable. `api.ts` remains a shim until P2 completes.

## 11. Testing strategy

- **Rust** (`tests.rs`): Framer tests covering CRLF, `\r\n` split across chunks, a multi-byte char split across chunks, multi-line `data:`, comments, `[DONE]`, a missing trailing blank line and NDJSON. Also `auth_header` origin matching (scheme/host/port, IDN, trailing slash) and redirect auth stripping.
- **TS**: add `vitest` as a dev dependency. It is the only test dependency; `npm run build` is unaffected. Write **recorded-fixture golden tests** per dialect: `fixtures/<provider>/<case>.sse` → expected `ParserOut[]`. Cases: text, reasoning, parallel tool calls, tool call + reasoning (DeepSeek), Mistral chunk arrays, think-tags split across chunks, Anthropic thinking + signature + tool_use, Responses with encrypted reasoning, error mid-stream. Also run history-conversion snapshot tests per dialect from the same `ChatMessage[]` fixture, including tool images, cancelled tool calls and a provider switch mid-conversation.
- **Manual matrix** before release: one chat, one agent run and one abort per provider in §2 that the developer has keys for. Local servers are tested with Ollama and LM Studio installed.

## 12. Open risks

- **Parameter acceptance drifts** per model. Mitigations: drop-don't-fail, catalog `supported_parameters`, and a single automatic retry without the offending param when a 400 names it (`invalid_request` + param name in the message). The retry is shown as a toast.
- **Anthropic thinking control differs by generation** (adaptive vs budget). Keep the override table small and default to adaptive for unknown Claude ids. If that returns a 400, retry once with the legacy form and cache the result per model.
- **Gemini compat thought-signature placement** has thin documentation. Preserving `extra_content` verbatim on tool calls is the safe path, and native Gemini in P4 removes the dependency.
- **xAI Chat Completions is deprecated.** Ship xAI on Responses as soon as P4 lands, or pull the Responses adapter forward if xAI is a priority.
- **Remote control (future)**: because keys and HTTP live in Rust, a later remote-control server can drive generation without ever giving the remote client a key. Keep `runModel` free of React state so it can move behind a Rust-hosted session later.

## Sources

- Anthropic thinking / adaptive thinking / effort: https://platform.claude.com/docs/en/build-with-claude/thinking , https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking (steering & cost page)
- Anthropic CORS header: https://simonwillison.net/2024/Aug/23/anthropic-dangerous-direct-browser-access
- OpenAI Responses streaming events: https://developers.openai.com/api/reference/resources/responses/streaming-events
- Gemini OpenAI compatibility: https://aistudio.google.com/docs/openai (formerly ai.google.dev/gemini-api/docs/openai)
- xAI reasoning / Responses: https://docs.x.ai/developers/model-capabilities/text/reasoning , https://docs.x.ai/developers/rest-api-reference/inference/chat-completions.md
- Groq reasoning: https://console.groq.com/docs/reasoning
- DeepSeek thinking mode: https://api-docs.deepseek.com/guides/thinking_mode/
- Mistral reasoning: https://docs.mistral.ai/studio-api/conversations/reasoning
- Ollama OpenAI / Anthropic compatibility: https://docs.ollama.com/api/openai-compatibility , https://docs.ollama.com/api/anthropic-compatibility
- LM Studio: https://lmstudio.ai/docs/developer/openai-api , https://lmstudio.ai/docs/developer/anthropic-compat , https://lmstudio.ai/changelog/lmstudio-v0.4.1
- OpenRouter reasoning tokens / Responses beta / Messages: https://openrouter.ai/docs/guides/best-practices/reasoning-tokens , https://openrouter.ai/docs/api/reference/responses/overview.md
- keyring crate: https://docs.rs/crate/keyring/3.6.3 , https://lib.rs/crates/keyring
