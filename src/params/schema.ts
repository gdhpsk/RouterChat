// Parameter specifications (port of legacy src/params.ts with provider scoping).
// Every spec carries `scope` (which provider kinds show/send it; undefined = common),
// `canonical` (which CanonicalParams field it feeds; undefined = passthrough at `path`)
// and `tier` ("basic" specs appear in Tune ▸ Basics).
import type { CanonicalParam, ProviderKind } from "../core/types";

export type ParamKind =
  | "number" // float, slider + input
  | "int" // integer input
  | "bool" // toggle
  | "select" // searchable dropdown (single)
  | "multiselect" // dropdown (multi) -> string[]
  | "text" // single-line string
  | "textarea" // multi-line string
  | "list" // free-form tags / dynamic multi-select -> string[]
  | "json"; // must parse as JSON

/** Where a control's options come from at runtime. */
export type DynamicSource = "providers" | "models" | "tools" | "quantizations" | "serviceTiers";

export interface ParamSpec {
  key: string;
  label: string;
  group: string;
  kind: ParamKind;
  /**
   * Where the value goes in the wire body (passthrough specs) or the conventional
   * OpenAI-style path (canonical specs; informational, shown as the JSON path).
   * Special roots:
   *   ["$plugin", id, ...field]  -> plugins: [{ id, ...field }] (OpenRouter)
   *   ["$suffix"]                -> appended to the model id (":online", ":nitro", …) (OpenRouter)
   *   ["$headers", name]         -> request header (comma-joined for lists)
   *   ["$meta", name]            -> adapter option, never written to the body
   */
  path: string[];
  default: unknown;
  help: string;
  /** provider kinds that show/send this spec; undefined = common (shown when supported) */
  scope?: ProviderKind[];
  /** canonical field this spec feeds; undefined = passthrough at `path` */
  canonical?: CanonicalParam;
  /** "basic" specs appear in Tune ▸ Basics */
  tier: "basic" | "advanced";
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  /** description per option, shown in the dropdown */
  optionHelp?: Record<string, string>;
  allowCustom?: boolean;
  /** options loaded at runtime (merged with static options) */
  dynamic?: DynamicSource;
  /** list kinds: order matters (shown numbered, reorderable) */
  ordered?: boolean;
  /** select: parse the chosen value as JSON when it looks like JSON */
  jsonish?: boolean;
  /** matching entry in a model's / endpoint's OpenRouter-style `supported_parameters` (any of) */
  supportKey?: string | string[];
  /** only relevant when the model can output this modality ("image|audio" = any of) */
  requiresOutput?: string;
  placeholder?: string;
  rows?: number;
  /** templates offered for json fields */
  templates?: { label: string; value: string }[];
}

export const GROUPS = [
  "Sampling",
  "Length & Output",
  "Reasoning",
  "Structured Output",
  "Tools",
  "Request",
  "Provider Routing",
  "Max Price",
  "Plugins & Web",
  "OpenRouter",
  "Anthropic",
  "Google",
  "Local",
  "Groq",
] as const;

export type ParamGroup = (typeof GROUPS)[number];

const OR: ProviderKind[] = ["openrouter"];
const ANTHROPIC: ProviderKind[] = ["anthropic", "anthropic-compatible", "openrouter"];
const GOOGLE: ProviderKind[] = ["google"];
const LOCAL: ProviderKind[] = ["ollama"];
const GROQ: ProviderKind[] = ["groq"];

const JSON_SCHEMA_TEMPLATE = JSON.stringify(
  {
    type: "json_schema",
    json_schema: {
      name: "answer",
      strict: true,
      schema: {
        type: "object",
        properties: {
          answer: { type: "string", description: "The answer" },
          confidence: { type: "number", description: "0-1 confidence" },
        },
        required: ["answer", "confidence"],
        additionalProperties: false,
      },
    },
  },
  null,
  2,
);

const TOOLS_TEMPLATE = JSON.stringify(
  [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Get the current weather for a location",
        parameters: {
          type: "object",
          properties: {
            location: { type: "string", description: "City and country, e.g. Paris, France" },
            unit: { type: "string", enum: ["celsius", "fahrenheit"] },
          },
          required: ["location"],
        },
      },
    },
  ],
  null,
  2,
);

export const PARAMS: ParamSpec[] = [
  // ───────── Sampling
  { key: "temperature", label: "Temperature", group: "Sampling", kind: "number", path: ["temperature"], canonical: "temperature", tier: "basic", default: 1, min: 0, max: 2, step: 0.01, supportKey: "temperature", help: "Randomness of sampling. 0 is (near) deterministic, higher is more creative. Range 0–2 (Anthropic clamps to 0–1)." },
  { key: "top_p", label: "Top P", group: "Sampling", kind: "number", path: ["top_p"], canonical: "topP", tier: "advanced", default: 1, min: 0, max: 1, step: 0.01, supportKey: "top_p", help: "Nucleus sampling: only consider tokens whose cumulative probability reaches P. Range 0–1." },
  { key: "top_k", label: "Top K", group: "Sampling", kind: "int", path: ["top_k"], canonical: "topK", tier: "advanced", default: 40, min: 0, max: 200, step: 1, supportKey: "top_k", help: "Only sample from the K most likely tokens. 0 disables. Not supported by OpenAI models." },
  { key: "min_p", label: "Min P", group: "Sampling", kind: "number", path: ["min_p"], canonical: "minP", tier: "advanced", default: 0.05, min: 0, max: 1, step: 0.01, supportKey: "min_p", help: "Minimum probability for a token, relative to the most likely token. Range 0–1." },
  { key: "top_a", label: "Top A", group: "Sampling", kind: "number", path: ["top_a"], canonical: "topA", tier: "advanced", default: 0, min: 0, max: 1, step: 0.01, supportKey: "top_a", help: "Only consider tokens with sufficiently high probability relative to the top token (dynamic Top-P). Range 0–1." },
  { key: "frequency_penalty", label: "Frequency penalty", group: "Sampling", kind: "number", path: ["frequency_penalty"], canonical: "frequencyPenalty", tier: "advanced", default: 0, min: -2, max: 2, step: 0.01, supportKey: "frequency_penalty", help: "Penalise tokens proportional to how often they already appeared. Range -2–2." },
  { key: "presence_penalty", label: "Presence penalty", group: "Sampling", kind: "number", path: ["presence_penalty"], canonical: "presencePenalty", tier: "advanced", default: 0, min: -2, max: 2, step: 0.01, supportKey: "presence_penalty", help: "Penalise tokens that have appeared at all, regardless of count. Range -2–2." },
  { key: "repetition_penalty", label: "Repetition penalty", group: "Sampling", kind: "number", path: ["repetition_penalty"], canonical: "repetitionPenalty", tier: "advanced", default: 1, min: 0, max: 2, step: 0.01, supportKey: "repetition_penalty", help: "Reduces repetition of input tokens. 1 = no penalty. Range 0–2." },
  { key: "seed", label: "Seed", group: "Sampling", kind: "int", path: ["seed"], canonical: "seed", tier: "advanced", default: 42, supportKey: "seed", help: "Deterministic sampling seed (best-effort; not every provider honours it)." },
  { key: "logit_bias", label: "Logit bias", group: "Sampling", kind: "json", path: ["logit_bias"], canonical: "logitBias", tier: "advanced", default: "{\n  \"50256\": -100\n}", rows: 4, supportKey: "logit_bias", help: "JSON map of token ID → bias (-100 to 100). Tokenizer-specific." },

  // ───────── Length & Output
  { key: "max_tokens", label: "Max tokens", group: "Length & Output", kind: "int", path: ["max_tokens"], canonical: "maxTokens", tier: "basic", default: 4096, min: 1, step: 1, supportKey: ["max_tokens", "max_completion_tokens"], help: "Upper bound on generated tokens (including reasoning tokens on some models). The slider is capped at the model's output limit." },
  { key: "stop", label: "Stop sequences", group: "Length & Output", kind: "list", path: ["stop"], canonical: "stop", tier: "advanced", default: [], allowCustom: true, supportKey: "stop", placeholder: "Add stop sequence", help: "Generation stops when any of these strings is produced. Type a value and press Enter. Use \\n for a newline." },
  { key: "verbosity", label: "Verbosity", group: "Length & Output", kind: "select", path: ["verbosity"], canonical: "verbosity", tier: "advanced", default: "medium", options: ["low", "medium", "high"], optionHelp: { low: "Terse answers", medium: "Balanced (model default)", high: "Thorough, detailed answers" }, supportKey: "verbosity", help: "Constrains response length/detail on models that support it (e.g. GPT-5 family)." },
  { key: "logprobs", label: "Logprobs", group: "Length & Output", kind: "bool", path: ["logprobs"], canonical: "logprobs", tier: "advanced", default: true, supportKey: "logprobs", help: "Return log probabilities of each output token. Shown under the message." },
  { key: "top_logprobs", label: "Top logprobs", group: "Length & Output", kind: "int", path: ["top_logprobs"], canonical: "topLogprobs", tier: "advanced", default: 5, min: 0, max: 20, step: 1, supportKey: "top_logprobs", help: "Number of most-likely alternatives returned per token (0–20). Requires logprobs." },
  { key: "modalities", label: "Output modalities", group: "Length & Output", kind: "multiselect", path: ["modalities"], canonical: "modalities", tier: "advanced", default: ["text", "image"], options: ["text", "image", "audio"], requiresOutput: "image|audio", help: "Request non-text output, e.g. [text, image] for image-generation models." },
  { key: "image_config.aspect_ratio", label: "Image aspect ratio", group: "Length & Output", kind: "select", path: ["image_config", "aspect_ratio"], canonical: "imageConfig", tier: "advanced", default: "1:1", allowCustom: true, options: ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"], optionHelp: { "1:1": "Square", "16:9": "Widescreen landscape", "9:16": "Portrait / phone", "21:9": "Ultrawide" }, requiresOutput: "image", help: "Aspect ratio for image-generation models." },
  { key: "image_config.image_size", label: "Image size", group: "Length & Output", kind: "select", path: ["image_config", "image_size"], canonical: "imageConfig", tier: "advanced", default: "1K", allowCustom: true, options: ["1K", "2K", "4K"], requiresOutput: "image", help: "Resolution for image-generation models that support it." },
  { key: "audio.voice", label: "Audio voice", group: "Length & Output", kind: "select", path: ["audio", "voice"], canonical: "audio", tier: "basic", default: "alloy", allowCustom: true, options: ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"], requiresOutput: "audio", help: "Voice used by audio-output chat models." },
  { key: "audio.format", label: "Audio format", group: "Length & Output", kind: "select", path: ["audio", "format"], canonical: "audio", tier: "advanced", default: "wav", options: ["wav", "mp3", "flac", "opus", "pcm16"], requiresOutput: "audio", help: "Output format for audio-output chat models (streaming automatically uses PCM16 wrapped to WAV)." },
  { key: "speech.voice", label: "Speech voice", group: "Length & Output", kind: "select", path: ["voice"], canonical: "speech", tier: "basic", default: "alloy", allowCustom: true, options: ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"], requiresOutput: "speech", help: "Voice identifier for text-to-speech (Speech) models." },
  { key: "speech.format", label: "Speech format", group: "Length & Output", kind: "select", path: ["response_format"], canonical: "speech", tier: "advanced", default: "mp3", options: ["mp3", "wav", "opus", "flac", "pcm"], requiresOutput: "speech", help: "Audio container format returned by text-to-speech models." },
  { key: "speech.speed", label: "Speech speed", group: "Length & Output", kind: "number", path: ["speed"], canonical: "speech", tier: "basic", default: 1, min: 0.25, max: 4, step: 0.05, requiresOutput: "speech", help: "Playback speed multiplier for text-to-speech (0.25–4.0)." },
  { key: "video_config.duration", label: "Video duration (s)", group: "Length & Output", kind: "select", path: ["duration"], canonical: "videoConfig", tier: "basic", default: "5", allowCustom: true, options: ["4", "5", "6", "8", "10"], requiresOutput: "video", help: "Target video clip duration in seconds." },
  { key: "video_config.resolution", label: "Video resolution", group: "Length & Output", kind: "select", path: ["resolution"], canonical: "videoConfig", tier: "basic", default: "720p", allowCustom: true, options: ["480p", "720p", "1080p"], requiresOutput: "video", help: "Output resolution for video-generation models." },
  { key: "video_config.aspect_ratio", label: "Video aspect ratio", group: "Length & Output", kind: "select", path: ["aspect_ratio"], canonical: "videoConfig", tier: "advanced", default: "16:9", allowCustom: true, options: ["16:9", "9:16", "1:1", "4:3", "3:4"], requiresOutput: "video", help: "Aspect ratio for video-generation models." },
  { key: "rerank.top_n", label: "Top N results", group: "Length & Output", kind: "int", path: ["top_n"], canonical: "rerankTopN", tier: "basic", default: 10, min: 1, max: 100, step: 1, requiresOutput: "rerank", help: "Maximum number of top-ranked documents to return (1–100)." },
  { key: "embeddings.dimensions", label: "Embedding dimensions", group: "Length & Output", kind: "int", path: ["dimensions"], canonical: "embeddingDimensions", tier: "advanced", default: 1536, min: 64, max: 4096, step: 64, requiresOutput: "embeddings", help: "Optional output vector dimensionality for embedding models that support truncation (64–4096)." },

  // ───────── Reasoning
  { key: "reasoning.enabled", label: "Reasoning enabled", group: "Reasoning", kind: "bool", path: ["reasoning", "enabled"], canonical: "reasoning", tier: "basic", default: true, supportKey: "reasoning", help: "Turn thinking on/off for hybrid reasoning models. Uses medium effort if nothing else is set." },
  { key: "reasoning.effort", label: "Reasoning effort", group: "Reasoning", kind: "select", path: ["reasoning", "effort"], canonical: "reasoning", tier: "basic", default: "medium", allowCustom: true, options: ["max", "xhigh", "high", "medium", "low", "minimal", "none"], optionHelp: { max: "Maximum thinking (where supported)", xhigh: "~95% of max tokens for thinking", high: "~80% of max tokens", medium: "~50% of max tokens", low: "~20% of max tokens", minimal: "~10% of max tokens", none: "Disable reasoning" }, supportKey: "reasoning", help: "Effort level. Values a model doesn't offer are clamped to the nearest one it does. Don't combine with reasoning max tokens." },
  { key: "reasoning.max_tokens", label: "Reasoning max tokens", group: "Reasoning", kind: "int", path: ["reasoning", "max_tokens"], canonical: "reasoning", tier: "advanced", default: 8000, min: 0, max: 64000, step: 256, supportKey: "reasoning", help: "Explicit thinking-token budget (Anthropic/Gemini style). Don't combine with effort." },
  { key: "reasoning.exclude", label: "Hide reasoning", group: "Reasoning", kind: "bool", path: ["reasoning", "exclude"], canonical: "reasoning", tier: "advanced", default: false, supportKey: "reasoning", help: "Model still reasons, but reasoning text is not returned." },
  { key: "include_reasoning", label: "Include reasoning (legacy)", group: "Reasoning", kind: "bool", path: ["include_reasoning"], scope: OR, tier: "advanced", default: true, supportKey: "include_reasoning", help: "Legacy flag for returning reasoning. Prefer the reasoning object above." },

  // ───────── Structured output
  { key: "response_format", label: "Response format", group: "Structured Output", kind: "json", path: ["response_format"], canonical: "responseFormat", tier: "basic", default: "{\n  \"type\": \"json_object\"\n}", rows: 8, supportKey: ["response_format", "structured_outputs"], help: "Force JSON output ({\"type\":\"json_object\"}) or a strict JSON schema ({\"type\":\"json_schema\", ...}).", templates: [{ label: "JSON object", value: "{\n  \"type\": \"json_object\"\n}" }, { label: "JSON schema", value: JSON_SCHEMA_TEMPLATE }] },

  // ───────── Tools
  { key: "tools", label: "Tools", group: "Tools", kind: "json", path: ["tools"], canonical: "tools", tier: "advanced", default: TOOLS_TEMPLATE, rows: 12, supportKey: "tools", help: "OpenAI-format tool definitions. Tool calls are displayed in the chat; reply to them with a tool result.", templates: [{ label: "Example", value: TOOLS_TEMPLATE }, { label: "Empty", value: "[]" }] },
  { key: "tool_choice", label: "Tool choice", group: "Tools", kind: "select", path: ["tool_choice"], canonical: "toolChoice", tier: "advanced", default: "auto", options: ["auto", "none", "required"], optionHelp: { auto: "Model decides whether to call a tool", none: "Never call tools", required: "Must call at least one tool" }, dynamic: "tools", jsonish: true, allowCustom: true, supportKey: "tool_choice", help: "auto / none / required, or force a specific function from your Tools definition." },
  { key: "parallel_tool_calls", label: "Parallel tool calls", group: "Tools", kind: "bool", path: ["parallel_tool_calls"], canonical: "parallelToolCalls", tier: "advanced", default: true, supportKey: "parallel_tool_calls", help: "Allow the model to call several tools in one turn." },

  // ───────── Request
  { key: "stream", label: "Stream", group: "Request", kind: "bool", path: ["stream"], tier: "advanced", default: true, help: "Stream tokens as they are generated (on by default)." },
  { key: "service_tier", label: "Service tier", group: "Request", kind: "select", path: ["service_tier"], canonical: "serviceTier", tier: "advanced", default: "auto", allowCustom: true, dynamic: "serviceTiers", options: ["auto", "default", "flex", "priority", "scale"], optionHelp: { auto: "Provider decides", default: "Standard processing", flex: "Cheaper & slower; may queue or be rejected under load", priority: "Faster, more consistent latency at a higher price", scale: "Reserved Scale Tier capacity" }, help: "Provider service tier (e.g. OpenAI flex / priority). Passed through to providers that support it." },
  { key: "user", label: "User ID", group: "Request", kind: "text", path: ["user"], canonical: "user", tier: "advanced", default: "", placeholder: "end-user identifier", help: "Stable identifier for your end-user, for abuse tracking." },

  // ───────── Provider routing (OpenRouter)
  { key: "provider.sort", label: "Sort providers by", group: "Provider Routing", kind: "select", path: ["provider", "sort"], scope: OR, tier: "advanced", default: "price", options: ["price", "throughput", "latency"], optionHelp: { price: "Cheapest provider first", throughput: "Highest tokens/sec first", latency: "Lowest time-to-first-token first" }, help: "Disable load balancing and try providers in this order of preference." },
  { key: "provider.order", label: "Provider order", group: "Provider Routing", kind: "list", path: ["provider", "order"], scope: OR, tier: "advanced", default: [], dynamic: "providers", ordered: true, allowCustom: true, placeholder: "Add provider", help: "Providers to try, in order. Endpoint tags like deepinfra/turbo pin a specific variant." },
  { key: "provider.only", label: "Only providers", group: "Provider Routing", kind: "list", path: ["provider", "only"], scope: OR, tier: "advanced", default: [], dynamic: "providers", allowCustom: true, placeholder: "Add provider", help: "Allow only these providers." },
  { key: "provider.ignore", label: "Ignore providers", group: "Provider Routing", kind: "list", path: ["provider", "ignore"], scope: OR, tier: "advanced", default: [], dynamic: "providers", allowCustom: true, placeholder: "Add provider", help: "Never route to these providers." },
  { key: "provider.allow_fallbacks", label: "Allow fallbacks", group: "Provider Routing", kind: "bool", path: ["provider", "allow_fallbacks"], scope: OR, tier: "advanced", default: true, help: "Allow backup providers when the preferred ones are unavailable." },
  { key: "provider.require_parameters", label: "Require parameters", group: "Provider Routing", kind: "bool", path: ["provider", "require_parameters"], scope: OR, tier: "advanced", default: true, help: "Only route to providers that support every parameter in this request." },
  { key: "provider.data_collection", label: "Data collection", group: "Provider Routing", kind: "select", path: ["provider", "data_collection"], scope: OR, tier: "advanced", default: "deny", options: ["allow", "deny"], optionHelp: { allow: "Any provider (default)", deny: "Exclude providers that may store or train on your data" }, help: "Data retention policy filter." },
  { key: "provider.zdr", label: "Zero data retention", group: "Provider Routing", kind: "bool", path: ["provider", "zdr"], scope: OR, tier: "advanced", default: true, help: "Only use ZDR endpoints." },
  { key: "provider.enforce_distillable_text", label: "Distillable text only", group: "Provider Routing", kind: "bool", path: ["provider", "enforce_distillable_text"], scope: OR, tier: "advanced", default: true, help: "Only use models whose output may be used for distillation." },
  { key: "provider.quantizations", label: "Quantizations", group: "Provider Routing", kind: "multiselect", path: ["provider", "quantizations"], scope: OR, tier: "advanced", default: [], dynamic: "quantizations", options: ["int4", "int8", "fp4", "fp6", "fp8", "fp16", "bf16", "fp32", "unknown"], help: "Only route to providers serving one of these quantization levels. Levels offered for this model are listed first." },
  { key: "provider.preferred_min_throughput", label: "Preferred min throughput", group: "Provider Routing", kind: "number", path: ["provider", "preferred_min_throughput"], scope: OR, tier: "advanced", default: 50, min: 0, max: 500, step: 1, help: "Prefer providers above this tokens/sec (soft preference)." },
  { key: "provider.preferred_max_latency", label: "Preferred max latency", group: "Provider Routing", kind: "number", path: ["provider", "preferred_max_latency"], scope: OR, tier: "advanced", default: 2, min: 0, max: 30, step: 0.1, help: "Prefer providers below this time-to-first-token in seconds (soft preference)." },

  // ───────── Max price (OpenRouter)
  { key: "provider.max_price.prompt", label: "Prompt ($/M tok)", group: "Max Price", kind: "number", path: ["provider", "max_price", "prompt"], scope: OR, tier: "advanced", default: 1, min: 0, step: 0.01, help: "Max USD per million prompt tokens." },
  { key: "provider.max_price.completion", label: "Completion ($/M tok)", group: "Max Price", kind: "number", path: ["provider", "max_price", "completion"], scope: OR, tier: "advanced", default: 5, min: 0, step: 0.01, help: "Max USD per million completion tokens." },
  { key: "provider.max_price.request", label: "Per request ($)", group: "Max Price", kind: "number", path: ["provider", "max_price", "request"], scope: OR, tier: "advanced", default: 0.01, min: 0, step: 0.001, help: "Max USD per request." },
  { key: "provider.max_price.image", label: "Per image ($)", group: "Max Price", kind: "number", path: ["provider", "max_price", "image"], scope: OR, tier: "advanced", default: 0.01, min: 0, step: 0.001, help: "Max USD per input image." },

  // ───────── Plugins & web (web search itself is driven by the conversation's tools.web)
  { key: "plugin.web.engine", label: "Search engine", group: "Plugins & Web", kind: "select", path: ["$plugin", "web", "engine"], canonical: "webSearch", scope: OR, tier: "basic", default: "native", allowCustom: true, options: ["native", "exa"], optionHelp: { native: "Provider's built-in search (OpenAI, Anthropic, Perplexity, xAI)", exa: "Exa search, works with any model" }, help: "Which search backend web search uses (when Web is on)." },
  { key: "plugin.web.max_results", label: "Max search results", group: "Plugins & Web", kind: "int", path: ["$plugin", "web", "max_results"], canonical: "webSearch", tier: "advanced", default: 5, min: 1, max: 25, step: 1, help: "Number of web results to retrieve (when Web is on)." },
  { key: "plugin.web.search_prompt", label: "Search prompt", group: "Plugins & Web", kind: "textarea", path: ["$plugin", "web", "search_prompt"], canonical: "webSearch", scope: OR, tier: "advanced", default: "", rows: 3, help: "Custom prompt used to attach the search results to the conversation (when Web is on)." },
  { key: "web_search_options.search_context_size", label: "Search context size", group: "Plugins & Web", kind: "select", path: ["web_search_options", "search_context_size"], canonical: "webSearch", tier: "advanced", default: "medium", options: ["low", "medium", "high"], optionHelp: { low: "Cheapest, least context", medium: "Balanced", high: "Most context, most expensive" }, supportKey: "web_search_options", help: "How much search context native-search models retrieve (when Web is on)." },
  { key: "plugin.file-parser.pdf.engine", label: "PDF engine", group: "Plugins & Web", kind: "select", path: ["$plugin", "file-parser", "pdf", "engine"], scope: OR, tier: "advanced", default: "pdf-text", allowCustom: true, options: ["pdf-text", "mistral-ocr", "native"], optionHelp: { "pdf-text": "Free text extraction (best for digital PDFs)", "mistral-ocr": "Paid OCR, for scanned PDFs and images", native: "Send the file to models that read PDFs natively" }, help: "How attached PDFs are processed (file-parser plugin)." },
  { key: "plugin.response-healing", label: "Response healing", group: "Plugins & Web", kind: "bool", path: ["$plugin", "response-healing"], scope: OR, tier: "advanced", default: true, help: "Automatically repair malformed JSON responses." },

  // ───────── OpenRouter
  { key: "model_suffix", label: "Model variant", group: "OpenRouter", kind: "select", path: ["$suffix"], scope: OR, tier: "advanced", default: ":nitro", allowCustom: true, options: [":online", ":nitro", ":floor", ":exacto", ":thinking", ":free", ":extended"], optionHelp: { ":online": "Adds web search", ":nitro": "Fastest providers first (sort by throughput)", ":floor": "Cheapest providers first (sort by price)", ":exacto": "Providers with the best tool-calling quality", ":thinking": "Reasoning-enabled variant", ":free": "Free variant (rate-limited)", ":extended": "Extended context variant" }, help: "Shortcut suffix appended to the model id." },
  { key: "models", label: "Fallback models", group: "OpenRouter", kind: "list", path: ["models"], scope: OR, tier: "advanced", default: [], dynamic: "models", ordered: true, allowCustom: true, placeholder: "Add fallback model", help: "Tried in order if the primary model fails, is rate-limited or refuses." },
  { key: "transforms", label: "Transforms", group: "OpenRouter", kind: "list", path: ["transforms"], scope: OR, tier: "advanced", default: ["middle-out"], options: ["middle-out"], allowCustom: true, placeholder: "Add transform", help: "Prompt transforms. \"middle-out\" compresses prompts that exceed the context window." },
  { key: "usage.include", label: "Include usage", group: "OpenRouter", kind: "bool", path: ["usage", "include"], scope: OR, tier: "advanced", default: true, help: "Return token counts and cost with the response (on by default)." },
  { key: "debug.echo_upstream_body", label: "Echo upstream body", group: "OpenRouter", kind: "bool", path: ["debug", "echo_upstream_body"], scope: OR, tier: "advanced", default: true, help: "Debug: return the exact body OpenRouter sent upstream (streaming only). Visible in a message's raw view." },

  // ───────── Anthropic
  { key: "anthropic.prompt_cache", label: "Prompt caching", group: "Anthropic", kind: "bool", path: ["$meta", "promptCache"], canonical: "promptCache", scope: ANTHROPIC, tier: "advanced", default: true, help: "Mark the system prompt, tools and the last user turns as cacheable (cache_control). Cuts cost and latency of long chats and agent loops. On by default for Claude models." },
  { key: "anthropic.thinking_display", label: "Thinking display", group: "Anthropic", kind: "select", path: ["thinking", "display"], canonical: "reasoning", scope: ["anthropic", "anthropic-compatible"], tier: "advanced", default: "summarized", options: ["summarized", "omitted"], optionHelp: { summarized: "Return a summary of the model's thinking", omitted: "Think without returning any thinking text" }, help: "What adaptive-thinking Claude models return while they think." },
  { key: "anthropic.betas", label: "Beta headers", group: "Anthropic", kind: "list", path: ["$headers", "anthropic-beta"], scope: ["anthropic", "anthropic-compatible"], tier: "advanced", default: [], allowCustom: true, placeholder: "Add beta flag", help: "Values sent in the anthropic-beta header, e.g. context-1m-2025-08-07." },
  { key: "anthropic.web_search_version", label: "Web search tool version", group: "Anthropic", kind: "text", path: ["$meta", "webSearchToolVersion"], scope: ["anthropic", "anthropic-compatible"], tier: "advanced", default: "web_search_20250305", placeholder: "web_search_20250305", help: "Server tool type used when Web is on." },

  // ───────── Google
  { key: "google.safety_settings", label: "Safety settings", group: "Google", kind: "json", path: ["extra_body", "google", "safety_settings"], scope: GOOGLE, tier: "advanced", default: "[\n  { \"category\": \"HARM_CATEGORY_DANGEROUS_CONTENT\", \"threshold\": \"BLOCK_ONLY_HIGH\" }\n]", rows: 6, help: "Gemini safety settings (array of {category, threshold})." },
  { key: "google.cached_content", label: "Cached content", group: "Google", kind: "text", path: ["extra_body", "google", "cached_content"], scope: GOOGLE, tier: "advanced", default: "", placeholder: "cachedContents/…", help: "Name of an explicit Gemini context cache to use." },

  // ───────── Local
  { key: "ollama.num_ctx", label: "Context window (num_ctx)", group: "Local", kind: "int", path: ["options", "num_ctx"], scope: LOCAL, tier: "advanced", default: 8192, min: 512, max: 1048576, step: 512, help: "Context size Ollama loads the model with. Only honoured by Ollama's native API; the OpenAI-compatible endpoint may ignore it." },
  { key: "ollama.keep_alive", label: "Keep alive", group: "Local", kind: "text", path: ["keep_alive"], scope: LOCAL, tier: "advanced", default: "5m", placeholder: "5m, 1h, -1", help: "How long Ollama keeps the model in memory after the request." },

  // ───────── Groq
  { key: "groq.reasoning_format", label: "Reasoning format", group: "Groq", kind: "select", path: ["reasoning_format"], scope: GROQ, tier: "advanced", default: "parsed", options: ["parsed", "raw", "hidden"], optionHelp: { parsed: "Reasoning in a separate field (default here)", raw: "Reasoning inside <think> tags in the content (not allowed with tools/JSON)", hidden: "Don't return reasoning" }, help: "How Groq returns reasoning for models that think." },
];

export const PARAM_BY_KEY: Record<string, ParamSpec> = Object.fromEntries(PARAMS.map((p) => [p.key, p]));

/** Params that are on by default for new conversations. */
export const DEFAULT_ON: ReadonlySet<string> = new Set(["stream", "usage.include"]);

/** Keys that existed in v0.3 param states but are no longer specs (removed by normalizeParamState). */
export const RETIRED_KEYS: readonly string[] = ["plugin.web"];
