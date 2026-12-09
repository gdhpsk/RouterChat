// ParamState + conversation → canonical ChatRequest (providers.md §4.5, §4.8, §5.2 shared rules).
import type { ChatMessage, DecisionQuestion, Dialect, ModelInfo, ModelRef, ParamState, ProviderConfig, ProviderKind } from "../core/types";
import { DEFAULT_ON, PARAMS, type ParamSpec } from "../params/schema";
import { ParamError, coerceValue, isPlainObject, normalizeParamState, parseExtraBody, setPath, toList } from "../params/state";
import { UNGATED_PARAMS } from "../params/support";
import "./registry"; // registers the built-in openai-chat adapter before dialects are chosen
import { getModel } from "./catalog";
import { DEF_BY_KIND, type ProviderDefImpl } from "./defs";
import { isDialectRegistered } from "./dialects";
import { formatModelRef, parseModelRef, resolveProvider } from "./lookup";
import { toolDefsFromOpenAI } from "./toolschema";
import { ProviderError, type CanonicalParams, type ChatRequest, type ToolDef } from "./types";

export interface CollectedParams {
  params: CanonicalParams;
  passthrough: Record<string, unknown>;
  extraBody: Record<string, unknown>;
  tools: ToolDef[];
  dropped: ChatRequest["dropped"];
  /** the "stream" spec when the user set it */
  stream?: boolean;
}

const KIND_LABEL: Partial<Record<ProviderKind, string>> = { "anthropic-compatible": "Anthropic-compatible", "openai-compatible": "OpenAI-compatible" };

function kindLabel(kind: ProviderKind): string {
  return KIND_LABEL[kind] ?? DEF_BY_KIND[kind]?.label ?? kind;
}

function scopeText(scope: readonly ProviderKind[]): string {
  const names = scope.map(kindLabel);
  return names.length > 2 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names.join(" and ");
}

function outputModalities(model: ModelInfo | undefined): string[] | undefined {
  if (!model) return undefined;
  if (model.architecture?.output_modalities?.length) return model.architecture.output_modalities;
  if (model.caps.source !== "default") return model.caps.output;
  return undefined;
}

function isEmptyValue(spec: ParamSpec, value: unknown): boolean {
  if ((spec.kind === "text" || spec.kind === "textarea" || spec.kind === "select") && value === "") return true;
  if ((spec.kind === "list" || spec.kind === "multiselect") && Array.isArray(value) && value.length === 0) return true;
  return value === undefined || value === null;
}

function toolChoiceOf(value: unknown): CanonicalParams["toolChoice"] | undefined {
  if (value === "auto" || value === "none" || value === "required") return value;
  if (typeof value === "string" && value.trim()) return { name: value.trim() };
  if (isPlainObject(value)) {
    const fn = isPlainObject(value.function) ? value.function : value;
    if (typeof fn.name === "string") return { name: fn.name };
  }
  return undefined;
}

function responseFormatOf(value: unknown): CanonicalParams["responseFormat"] | "text" | "raw" {
  if (!isPlainObject(value)) return "raw";
  if (value.type === "json_object") return { type: "json_object" };
  if (value.type === "text") return "text";
  if (value.type === "json_schema") {
    const js = isPlainObject(value.json_schema) ? value.json_schema : value;
    const schema = isPlainObject(js.schema) ? js.schema : null;
    if (!schema) return "raw";
    const name = typeof js.name === "string" ? js.name : "response";
    return typeof js.strict === "boolean" ? { type: "json_schema", name, schema, strict: js.strict } : { type: "json_schema", name, schema };
  }
  return "raw";
}

/**
 * Maps ParamState (+ the conversation's web toggle) to canonical params for a provider kind and model.
 * Enabled params the provider/model can't take are listed in `dropped` (never sent).
 * Throws ParamError for invalid values (bad JSON etc.).
 */
export function collectParams(state: ParamState, kind: ProviderKind, model: ModelInfo | undefined, webSearch = false): CollectedParams {
  const st = normalizeParamState(state);
  const def = DEF_BY_KIND[kind];
  const supported = new Set(def?.params.canonical ?? []);
  const caps = model?.caps;
  const known = !!caps && caps.source !== "default";
  const outMods = outputModalities(model);
  const label = kindLabel(kind);

  const params: CanonicalParams = {};
  const passthrough: Record<string, unknown> = {};
  const plugins = new Map<string, Record<string, unknown>>();
  const dropped: ChatRequest["dropped"] = [];
  const reasoning: NonNullable<CanonicalParams["reasoning"]> = {};
  const imageConfig: NonNullable<CanonicalParams["imageConfig"]> = {};
  const audio: NonNullable<CanonicalParams["audio"]> = {};
  const speech: NonNullable<CanonicalParams["speech"]> = {};
  const videoConfig: NonNullable<CanonicalParams["videoConfig"]> = {};
  const web: Omit<NonNullable<CanonicalParams["webSearch"]>, "enabled"> = {};
  let tools: ToolDef[] = [];
  let stream: boolean | undefined;
  const drop = (spec: ParamSpec, reason: string) => {
    if (!DEFAULT_ON.has(spec.key)) dropped.push({ key: spec.key, reason });
  };

  for (const spec of PARAMS) {
    if (!st.enabled[spec.key]) continue;
    const value = coerceValue(spec, st.values[spec.key] ?? spec.default);
    if (isEmptyValue(spec, value)) continue;
    if (spec.key === "stream") {
      stream = value !== false;
      continue;
    }
    if (spec.scope && !spec.scope.includes(kind)) {
      drop(spec, `Only sent to ${scopeText(spec.scope)}`);
      continue;
    }
    if (spec.requiresOutput && outMods && !spec.requiresOutput.split("|").some((m) => outMods.includes(m))) {
      drop(spec, `This model doesn't output ${spec.requiresOutput.replace("|", " or ")}`);
      continue;
    }
    const c = spec.canonical;
    if (!c) {
      writePassthrough(spec, value, passthrough, plugins);
      continue;
    }
    if (c === "webSearch") {
      if (!webSearch) {
        drop(spec, "Web search is off for this chat");
        continue;
      }
      if (spec.key === "plugin.web.engine") web.engine = String(value);
      else if (spec.key === "plugin.web.max_results") web.maxResults = Number(value);
      else if (spec.key === "plugin.web.search_prompt") web.searchPrompt = String(value);
      else if (spec.key === "web_search_options.search_context_size") web.contextSize = value as "low" | "medium" | "high";
      continue;
    }
    if (!supported.has(c)) {
      drop(spec, `${label} doesn't support this parameter`);
      continue;
    }
    if (caps?.params && !UNGATED_PARAMS.has(c) && !caps.params.includes(c)) {
      drop(spec, "This model doesn't support this parameter");
      continue;
    }
    if (c === "reasoning" && known && caps!.reasoning === null) {
      drop(spec, "This model doesn't reason");
      continue;
    }
    if ((c === "tools" || c === "toolChoice" || c === "parallelToolCalls") && known && !caps!.tools) {
      drop(spec, "This model can't call tools");
      continue;
    }
    switch (c) {
      case "temperature":
      case "topP":
      case "topK":
      case "minP":
      case "topA":
      case "frequencyPenalty":
      case "presencePenalty":
      case "repetitionPenalty":
      case "seed":
      case "maxTokens":
      case "topLogprobs":
        params[c] = Number(value);
        break;
      case "logitBias": {
        if (!isPlainObject(value)) throw new ParamError(`${spec.label}: must be a JSON object`);
        const lb: Record<string, number> = {};
        for (const [k, v] of Object.entries(value)) lb[k] = Number(v);
        params.logitBias = lb;
        break;
      }
      case "stop":
        params.stop = toList(value, true);
        break;
      case "verbosity":
        params.verbosity = String(value) as "low" | "medium" | "high";
        break;
      case "logprobs":
        params.logprobs = value === true;
        break;
      case "modalities":
        params.modalities = toList(value);
        break;
      case "imageConfig":
        if (spec.key === "image_config.aspect_ratio") imageConfig.aspectRatio = String(value);
        else imageConfig.imageSize = String(value);
        break;
      case "audio":
        if (spec.key === "audio.voice") audio.voice = String(value);
        else if (spec.key === "audio.format") audio.format = String(value);
        break;
      case "speech":
        if (spec.key === "speech.voice") speech.voice = String(value);
        else if (spec.key === "speech.format") speech.format = String(value);
        else if (spec.key === "speech.speed") speech.speed = Number(value);
        break;
      case "videoConfig":
        if (spec.key === "video_config.duration") {
          const n = Number(value);
          if (Number.isFinite(n) && n > 0) videoConfig.duration = n;
        } else if (spec.key === "video_config.resolution") videoConfig.resolution = String(value);
        else if (spec.key === "video_config.aspect_ratio") videoConfig.aspectRatio = String(value);
        break;
      case "rerankTopN":
        params.rerankTopN = Number(value);
        break;
      case "embeddingDimensions":
        params.embeddingDimensions = Number(value);
        break;
      case "reasoning":
        if (spec.key === "reasoning.enabled") reasoning.enabled = value === true;
        else if (spec.key === "reasoning.effort") reasoning.effort = String(value);
        else if (spec.key === "reasoning.max_tokens") reasoning.budgetTokens = Number(value);
        else if (spec.key === "reasoning.exclude") reasoning.exclude = value === true;
        else if (spec.key === "anthropic.thinking_display") reasoning.display = value === "omitted" ? "omitted" : "summarized";
        break;
      case "responseFormat": {
        const rf = responseFormatOf(value);
        if (rf === "raw") passthrough.response_format = value;
        else if (rf !== "text") params.responseFormat = rf;
        break;
      }
      case "tools":
        if (!Array.isArray(value)) throw new ParamError(`${spec.label}: must be a JSON array of tool definitions`);
        tools = toolDefsFromOpenAI(value);
        break;
      case "toolChoice": {
        const tc = toolChoiceOf(value);
        if (tc) params.toolChoice = tc;
        break;
      }
      case "parallelToolCalls":
        params.parallelToolCalls = value === true;
        break;
      case "serviceTier":
        params.serviceTier = String(value);
        break;
      case "user":
        params.user = String(value);
        break;
      case "promptCache":
        params.promptCache = value === true;
        break;
    }
  }

  if (Object.keys(reasoning).length) params.reasoning = reasoning;
  if (Object.keys(imageConfig).length) params.imageConfig = imageConfig;
  if (Object.keys(audio).length) params.audio = audio;
  if (Object.keys(speech).length) params.speech = speech;
  if (Object.keys(videoConfig).length) params.videoConfig = videoConfig;

  if (webSearch) {
    if (!supported.has("webSearch")) dropped.push({ key: "web", reason: `${label} has no web search` });
    else if (known && !caps!.webSearch) dropped.push({ key: "web", reason: "This model has no web search" });
    else params.webSearch = { enabled: true, ...web };
  }
  if (plugins.size) passthrough.plugins = [...plugins.values()];

  return { params, passthrough, extraBody: {}, tools, dropped, stream };
}

function writePassthrough(spec: ParamSpec, value: unknown, passthrough: Record<string, unknown>, plugins: Map<string, Record<string, unknown>>): void {
  const root = spec.path[0];
  if (root === "$suffix") {
    const sfx = String(value ?? "").trim();
    if (sfx) passthrough.$suffix = sfx.startsWith(":") ? sfx : `:${sfx}`;
    return;
  }
  if (root === "$plugin") {
    const id = spec.path[1];
    const rest = spec.path.slice(2);
    const p = plugins.get(id) ?? { id };
    if (rest.length === 0) {
      if (value === false) p.enabled = false;
    } else {
      if (typeof value === "string" && value === "") return;
      setPath(p, rest, value);
    }
    plugins.set(id, p);
    return;
  }
  if (root === "$headers") {
    const headers = (isPlainObject(passthrough.$headers) ? passthrough.$headers : {}) as Record<string, string>;
    headers[spec.path[1]] = Array.isArray(value) ? value.map(String).join(",") : String(value);
    passthrough.$headers = headers;
    return;
  }
  if (root === "$meta") {
    const meta = (isPlainObject(passthrough.$meta) ? passthrough.$meta : {}) as Record<string, unknown>;
    meta[spec.path[1]] = value;
    passthrough.$meta = meta;
    return;
  }
  setPath(passthrough, spec.path, value);
}

/* ───────────── history (shared rules, applied before any adapter) */

/**
 * Removes pending and notice messages, empty assistant error rows, and tool results whose call is not on the path
 * (they would make providers reject the request).
 */
export function prepareHistory(messages: readonly ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  const callIds = new Set<string>();
  for (const m of messages) {
    if (m.pending || m.notice) continue;
    if (m.role === "assistant") {
      if (m.error && !m.content && !m.toolCalls?.length) continue;
      for (const tc of m.toolCalls ?? []) callIds.add(tc.id);
    }
    if (m.role === "tool" && (!m.toolCallId || !callIds.has(m.toolCallId))) continue;
    out.push(m);
  }
  return out;
}

/* ───────────── dialect choice */

/** The instance override, the def's per-model choice, or its first dialect; falls back along def.dialects to a registered one. */
export function chooseDialect(cfg: ProviderConfig, def: ProviderDefImpl, model: ModelInfo | undefined): Dialect {
  const preferred = cfg.dialect && def.dialects.includes(cfg.dialect) ? cfg.dialect : def.chooseDialect?.(model, cfg) ?? def.dialects[0];
  const order = [preferred, ...def.dialects.filter((d) => d !== preferred)];
  return order.find((d) => isDialectRegistered(d)) ?? preferred;
}

/** Fallback chain for an already chosen dialect. */
export function dialectChain(def: ProviderDefImpl, dialect: Dialect): Dialect[] {
  return [dialect, ...def.dialects.filter((d) => d !== dialect)];
}

/** Canonical params a dialect can't express for a provider kind (beyond the def's own ParamSupport). */
function dialectDrops(dialect: Dialect, kind: ProviderKind, params: CanonicalParams, dropped: ChatRequest["dropped"]): void {
  if (dialect !== "openai-chat") return;
  if (params.webSearch && kind !== "openrouter") {
    delete params.webSearch;
    dropped.push({ key: "web", reason: "Web search needs this provider's native API (not available yet)" });
  }
}

const NON_STREAMING_DIALECTS: ReadonlySet<Dialect> = new Set([
  "decisions", "speech", "transcription", "embeddings", "rerank", "video", "image",
]);

export interface BuildArgs {
  ref: ModelRef;
  system: string;
  messages: ChatMessage[];
  params: ParamState;
  webSearch: boolean;
  tools: ToolDef[];
  convId?: string;
  stream?: boolean;
  decisionQuestions?: Record<string, DecisionQuestion>;
  rerankDocs?: string[];
}

export function buildChatRequest(args: BuildArgs): ChatRequest {
  const { providerId, modelId } = parseModelRef(args.ref);
  const r = resolveProvider(providerId);
  if (!r) throw new ProviderError(`Unknown provider "${providerId}". Add it in Settings ▸ Providers.`, null, "invalid_request", false, null);
  if (!modelId) throw new ProviderError("No model selected.", null, "invalid_request", false, null);
  const ref = formatModelRef(providerId, modelId);
  const model = getModel(ref);
  const collected = collectParams(args.params, r.cfg.kind, model, args.webSearch);
  const extraBody = parseExtraBody(args.params?.extraBody ?? "");
  const harnessNames = new Set(args.tools.map((t) => t.name));
  const tools = [...args.tools, ...collected.tools.filter((t) => !harnessNames.has(t.name))];
  const params = collected.params;
  if (args.decisionQuestions && Object.keys(args.decisionQuestions).length) params.decisionQuestions = args.decisionQuestions;
  if (args.rerankDocs?.length) params.rerankDocs = args.rerankDocs;
  let dialect = chooseDialect(r.cfg, r.def, model);
  if (params.decisionQuestions && r.cfg.kind === "openrouter" && isDialectRegistered("decisions")) {
    dialect = "decisions";
  }
  const dropped = collected.dropped;
  dialectDrops(dialect, r.cfg.kind, params, dropped);
  const stream = NON_STREAMING_DIALECTS.has(dialect) ? false : (args.stream ?? collected.stream ?? true);
  const req: ChatRequest = {
    ref,
    providerId,
    modelId,
    model,
    dialect,
    system: args.system,
    messages: prepareHistory(args.messages),
    tools,
    params,
    passthrough: collected.passthrough,
    extraBody,
    stream,
    dropped,
  };
  if (args.convId) req.convId = args.convId;
  return req;
}
