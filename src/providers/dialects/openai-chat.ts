// Chat Completions dialect (OpenRouter, OpenAI fallback, Groq, DeepSeek, Mistral, Together, Fireworks, Cerebras,
// Gemini compat, Ollama, LM Studio, generic servers). Generalised port of the v0.3 SSE parser (legacy src/api.ts).
import type { Annotation, ChatMessage, GeneratedAudio, GeneratedVideo, MessageStats, ModelInfo, ProviderKind, ReasoningDetail, StreamDelta, TokenLogprob, ToolCall } from "../../core/types";
import { deepMerge, isPlainObject } from "../../params/state";
import { DEF_BY_KIND, type ProviderDefImpl } from "../defs";
import { errorFromHttp, errorFromObject } from "../errors";
import { resolveProvider } from "../lookup";
import { ThinkTagSplitter, clampEffort, detailsText, filterReasoningDetails, messageProviderId, tagDetails } from "../reasoning";
import { createToolIdMapper, toOpenAITool } from "../toolschema";
import type { CanonicalParams, ChatRequest, DialectAdapter, ParserOut, ProviderContext, ProviderQuirks, StreamParser, WireRequest } from "../types";
import { asArray, asNumber, asRecord, asString, dataUrlBase64, dataUrlMime, joinUrl, redactForDebug } from "../util";
import { base64ToBytes, bytesToBase64, concatBytes, detectAudioMagic, detectAudioMime, pcm16ToWavBytes } from "./_media";

type Json = Record<string, unknown>;

interface Target {
  kind: ProviderKind;
  quirks: ProviderQuirks;
  def: ProviderDefImpl | undefined;
}

function targetFor(req: ChatRequest, ctxDef?: ProviderDefImpl): Target {
  const def = ctxDef ?? resolveProvider(req.providerId)?.def;
  const kind = def?.kind ?? "openai-compatible";
  return { kind, quirks: def?.quirks ?? DEF_BY_KIND["openai-compatible"].quirks, def };
}

/* ───────────── history → wire messages */

const AUDIO_KINDS: ReadonlySet<ProviderKind> = new Set(["openrouter", "openai"]);
const PDF_KINDS: ReadonlySet<ProviderKind> = new Set(["openrouter", "openai"]);

function audioFormat(mime: string): string {
  if (mime.includes("wav")) return "wav";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
  return mime.split("/")[1] ?? "wav";
}

function modelReads(model: ModelInfo | undefined, modality: "pdf" | "audio"): boolean | null {
  if (!model || model.caps.source === "default") return null;
  return model.caps.input.includes(modality) || (modality === "pdf" && model.caps.input.includes("file"));
}

function userContent(m: ChatMessage, kind: ProviderKind, model: ModelInfo | undefined): string | Json[] {
  const atts = m.attachments ?? [];
  if (!atts.length) return m.content;
  let text = m.content;
  const media: Json[] = [];
  const notes: string[] = [];
  for (const a of atts) {
    if (a.kind === "text") {
      text += `\n\n<file name="${a.name}">\n${a.text ?? ""}\n</file>`;
      continue;
    }
    const url = a.dataUrl;
    if (a.kind === "image") {
      if (url) media.push({ type: "image_url", image_url: { url } });
      else notes.push(`[Image "${a.name}" could not be loaded]`);
    } else if (a.kind === "pdf") {
      const native = PDF_KINDS.has(kind) || modelReads(model, "pdf") === true;
      if (native && url) media.push({ type: "file", file: { filename: a.name, file_data: url } });
      else if (a.text) text += `\n\n<file name="${a.name}">\n${a.text}\n</file>`;
      else notes.push(`[PDF "${a.name}" not sent: this provider can't read PDFs]`);
    } else if (a.kind === "audio") {
      const native = AUDIO_KINDS.has(kind) || modelReads(model, "audio") === true;
      if (native && url) media.push({ type: "input_audio", input_audio: { data: dataUrlBase64(url), format: audioFormat(a.mime) } });
      else notes.push(`[Audio "${a.name}" not sent: this provider can't take audio]`);
    } else if (a.kind === "video") {
      if (url) media.push({ type: "video_url", video_url: { url } });
      else notes.push(`[Video "${a.name}" could not be loaded]`);
    }
  }
  if (notes.length) text += `\n\n${notes.join("\n")}`;
  if (!media.length) return text;
  const parts: Json[] = [];
  if (text.trim()) parts.push({ type: "text", text });
  parts.push(...media);
  return parts;
}

function toolResultContent(m: ChatMessage): string {
  const c = m.content ?? "";
  if (m.toolStatus === "error" && !/^error/i.test(c)) return `Error: ${c}`;
  if ((m.toolStatus === "denied" || m.toolStatus === "cancelled") && !c.trim()) return `The tool call was ${m.toolStatus}.`;
  return c;
}

/** Every assistant tool call needs a matching tool message right after it, or providers reject the request. */
export function pairToolResults(msgs: Json[]): Json[] {
  const out: Json[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    out.push(m);
    const calls = m.role === "assistant" && Array.isArray(m.tool_calls) ? (m.tool_calls as Json[]) : [];
    if (!calls.length) continue;
    const seen = new Set<string>();
    while (i + 1 < msgs.length && msgs[i + 1].role === "tool") {
      seen.add(String(msgs[i + 1].tool_call_id));
      out.push(msgs[++i]);
    }
    for (const tc of calls) {
      if (!seen.has(String(tc.id))) out.push({ role: "tool", tool_call_id: tc.id, content: "No result: this tool call was cancelled or not answered." });
    }
  }
  return out;
}

/** Converts the canonical history to Chat Completions messages for a provider. */
export function toChatMessages(req: ChatRequest, target: Target): Json[] {
  const { kind, quirks } = target;
  const out: Json[] = [];
  if (req.system.trim()) out.push({ role: "system", content: req.system });
  const mapId = quirks.toolIdFormat ? createToolIdMapper(quirks.toolIdFormat) : (id: string) => id;
  const echo = !!quirks.echoReasoningContent && req.tools.length > 0;
  let toolImages: { label: string; url: string }[] = [];
  const flushImages = () => {
    if (!toolImages.length) return;
    out.push({
      role: "user",
      content: [
        { type: "text", text: `[Images returned by tools: ${toolImages.map((i) => i.label).join(", ")}]` },
        ...toolImages.map((i) => ({ type: "image_url", image_url: { url: i.url } })),
      ],
    });
    toolImages = [];
  };
  for (const m of req.messages) {
    if (m.role !== "tool") flushImages();
    if (m.role === "tool") {
      out.push({ role: "tool", tool_call_id: mapId(m.toolCallId ?? ""), content: toolResultContent(m) });
      for (const url of m.toolImages ?? []) if (/^(data:|https?:)/.test(url)) toolImages.push({ label: m.toolName ?? "tool", url });
      continue;
    }
    if (m.role === "assistant") {
      const o: Json = { role: "assistant", content: m.content ?? "" };
      if (m.toolCalls?.length) {
        o.tool_calls = m.toolCalls.map((tc) => {
          const call: Json = { id: mapId(tc.id), type: "function", function: { name: tc.function.name, arguments: tc.function.arguments || "{}" } };
          const extra = asRecord(tc.extra?.extra_content);
          if (extra) call.extra_content = extra;
          return call;
        });
      }
      const sameProvider = messageProviderId(m) === req.providerId;
      if (kind === "openrouter") {
        const details = filterReasoningDetails(m, req.providerId);
        if (details.length) o.reasoning_details = details.map(stripFormatForWire);
      }
      if (echo) {
        o.reasoning_content = sameProvider ? detailsText(m.reasoningDetails ?? [], "deepseek-reasoning-content") || m.reasoning || "" : "";
      }
      out.push(o);
      continue;
    }
    if (m.role === "user") {
      out.push({ role: "user", content: userContent(m, kind, req.model) });
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }
  flushImages();
  return pairToolResults(out);
}

/** OpenRouter accepts its own detail objects back verbatim (format included). */
function stripFormatForWire(d: ReasoningDetail): Json {
  return { ...d } as Json;
}

/** OpenRouter + Claude: cache_control breakpoints on the system prompt and the last two user turns (≤ 4). */
function addCacheBreakpoints(messages: Json[]): void {
  const mark = (m: Json) => {
    if (typeof m.content === "string") {
      if (!m.content) return false;
      m.content = [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }];
      return true;
    }
    if (Array.isArray(m.content)) {
      const parts = m.content as Json[];
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i].type === "text") {
          parts[i] = { ...parts[i], cache_control: { type: "ephemeral" } };
          return true;
        }
      }
    }
    return false;
  };
  const sys = messages.find((m) => m.role === "system");
  if (sys) mark(sys);
  let n = 0;
  for (let i = messages.length - 1; i >= 0 && n < 2; i--) if (messages[i].role === "user" && mark(messages[i])) n++;
}

/* ───────────── canonical params → wire */

function mapReasoning(body: Json, r: NonNullable<CanonicalParams["reasoning"]>, kind: ProviderKind, model: ModelInfo | undefined): void {
  const caps = model?.caps.reasoning;
  const efforts = caps?.efforts;
  const off = r.enabled === false || r.effort === "none";
  const wantsEffort = !!r.effort && r.effort !== "none";
  switch (kind) {
    case "openrouter": {
      const o: Json = {};
      if (r.enabled !== undefined) o.enabled = r.enabled;
      // OpenRouter efforts: none … xhigh ("max" is clamped)
      if (r.effort) o.effort = clampEffort(r.effort, ["none", "minimal", "low", "medium", "high", "xhigh"]);
      if (r.budgetTokens !== undefined) o.max_tokens = r.budgetTokens;
      if (r.exclude !== undefined) o.exclude = r.exclude;
      if (Object.keys(o).length) body.reasoning = o;
      return;
    }
    case "deepseek": {
      if (off) body.thinking = { type: "disabled" };
      else if (r.enabled === true || wantsEffort) body.thinking = { type: "enabled" };
      if (!off && wantsEffort) {
        const e = r.effort!;
        body.reasoning_effort = e === "minimal" || e === "low" ? "low" : e === "medium" || e === "high" ? "high" : "max";
      }
      return;
    }
    case "groq": {
      const id = model?.id ?? String(body.model ?? "");
      if (/gpt-oss/i.test(id)) {
        if (wantsEffort) body.reasoning_effort = clampEffort(r.effort!, ["low", "medium", "high"]);
        if (r.exclude) body.include_reasoning = false;
      } else {
        if (off) body.reasoning_effort = "none";
        else if (r.enabled === true || wantsEffort) body.reasoning_effort = "default";
        if (r.exclude) body.reasoning_format = "hidden";
      }
      return;
    }
    case "google": {
      if (off) {
        if (!caps || caps.canDisable) body.reasoning_effort = "none";
        return;
      }
      if (wantsEffort) body.reasoning_effort = clampEffort(r.effort!, efforts?.filter((e) => e !== "none") ?? ["low", "medium", "high"]);
      else if (r.budgetTokens !== undefined) {
        deepMerge(body, { extra_body: { google: { thinking_config: { thinking_budget: r.budgetTokens, include_thoughts: !r.exclude } } } });
      }
      return;
    }
    default: {
      if (caps?.control === "fixed") return;
      if (off) {
        if (efforts?.includes("none")) body.reasoning_effort = "none";
        else if (kind === "ollama" || kind === "lmstudio" || kind === "openai-compatible") body.reasoning_effort = "none";
        else if (efforts?.includes("minimal")) body.reasoning_effort = "minimal";
        return;
      }
      if (wantsEffort) body.reasoning_effort = clampEffort(r.effort!, efforts?.filter((e) => e !== "none"));
      else if (r.enabled === true && efforts?.includes("medium")) body.reasoning_effort = "medium";
    }
  }
}

function applyParams(body: Json, req: ChatRequest, target: Target): void {
  const p = req.params;
  const { kind, quirks } = target;
  const set = (k: string, v: unknown) => {
    if (v !== undefined) body[k] = v;
  };
  set("temperature", p.temperature);
  set("top_p", p.topP);
  set("top_k", p.topK);
  set("min_p", p.minP);
  set("top_a", p.topA);
  set("frequency_penalty", p.frequencyPenalty);
  set("presence_penalty", p.presencePenalty);
  set("repetition_penalty", p.repetitionPenalty);
  set(quirks.seedField ?? "seed", p.seed);
  set("logit_bias", p.logitBias);
  set(quirks.maxTokensField ?? "max_tokens", p.maxTokens);
  if (p.stop?.length) body.stop = p.stop;
  set("verbosity", p.verbosity);
  set("logprobs", p.logprobs);
  if (p.topLogprobs !== undefined && p.logprobs !== false) body.top_logprobs = p.topLogprobs;
  if (p.modalities?.length) body.modalities = [...p.modalities];
  if (p.audio || p.modalities?.includes("audio")) {
    const mods = Array.isArray(body.modalities) ? [...(body.modalities as string[])] : ["text", "audio"];
    if (!mods.includes("audio")) mods.push("audio");
    body.modalities = mods;
    body.audio = {
      voice: p.audio?.voice ?? "alloy",
      format: req.stream ? "pcm16" : (p.audio?.format ?? "wav"),
    };
  }
  if (p.imageConfig) {
    const ic: Json = {};
    if (p.imageConfig.aspectRatio) ic.aspect_ratio = p.imageConfig.aspectRatio;
    if (p.imageConfig.imageSize) ic.image_size = p.imageConfig.imageSize;
    body.image_config = ic;
  }
  if (p.reasoning) mapReasoning(body, p.reasoning, kind, req.model);
  if (p.responseFormat) {
    const rf = p.responseFormat;
    if (rf.type === "json_object" || req.model?.caps.structured === "json_object" || kind === "deepseek") body.response_format = { type: "json_object" };
    else {
      const js: Json = { name: rf.name, schema: rf.schema };
      if (rf.strict !== undefined) js.strict = rf.strict;
      body.response_format = { type: "json_schema", json_schema: js };
    }
  }
  if (req.tools.length) {
    body.tools = req.tools.map(toOpenAITool);
    if (p.toolChoice !== undefined) body.tool_choice = typeof p.toolChoice === "string" ? p.toolChoice : { type: "function", function: { name: p.toolChoice.name } };
    if (p.parallelToolCalls !== undefined) body.parallel_tool_calls = p.parallelToolCalls;
  }
  set("service_tier", p.serviceTier);
  if (p.user !== undefined) body[kind === "openai" ? "safety_identifier" : "user"] = p.user;
  if (p.webSearch?.enabled && kind === "openrouter") {
    const plugins = Array.isArray(body.plugins) ? [...(body.plugins as Json[])] : [];
    const i = plugins.findIndex((x) => x.id === "web");
    const web: Json = i >= 0 ? { ...plugins[i] } : { id: "web" };
    delete web.enabled;
    if (p.webSearch.engine) web.engine = p.webSearch.engine;
    if (p.webSearch.maxResults !== undefined) web.max_results = p.webSearch.maxResults;
    if (p.webSearch.searchPrompt) web.search_prompt = p.webSearch.searchPrompt;
    if (i >= 0) plugins[i] = web;
    else plugins.push(web);
    body.plugins = plugins;
    if (p.webSearch.contextSize) deepMerge(body, { web_search_options: { search_context_size: p.webSearch.contextSize } });
  }
}

/** Passthrough without adapter directives ($suffix, $headers, $meta). */
function bodyPassthrough(pt: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(pt)) if (!k.startsWith("$")) out[k] = v;
  return out;
}

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const target = targetFor(req, ctx.def as ProviderDefImpl);
  const { kind, quirks } = target;
  const suffix = kind === "openrouter" && typeof req.passthrough.$suffix === "string" ? req.passthrough.$suffix : "";
  const modelId = suffix && !req.modelId.endsWith(suffix) ? req.modelId + suffix : req.modelId;
  const messages = toChatMessages(req, target);
  const claude = kind === "openrouter" && /^anthropic\//.test(req.modelId);
  if (claude && req.params.promptCache !== false) addCacheBreakpoints(messages);
  const body: Json = { model: modelId, messages };
  if (req.stream) {
    body.stream = true;
    if (quirks.streamUsageOption) body.stream_options = { include_usage: true };
  } else body.stream = false;
  // passthrough first so canonical mapping can merge into it (OpenRouter plugins + web search)
  deepMerge(body, bodyPassthrough(req.passthrough));
  applyParams(body, req, target);
  deepMerge(body, req.extraBody);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: req.stream ? "text/event-stream" : "application/json",
    ...(ctx.def.staticHeaders ?? {}),
    ...(ctx.cfg.headers ?? {}),
  };
  const extraHeaders = req.passthrough.$headers;
  if (isPlainObject(extraHeaders)) for (const [k, v] of Object.entries(extraHeaders)) if (v !== undefined && v !== "") headers[k] = String(v);

  return {
    url: joinUrl(ctx.baseUrl, ctx.def.paths["openai-chat"] ?? "/chat/completions"),
    method: "POST",
    headers,
    body: JSON.stringify(body),
    framing: quirks.sse === "spec" ? "sse" : "sse-lines",
    auth: { providerId: ctx.cfg.id, style: ctx.def.auth },
    debugBody: redactForDebug(body),
  };
}

/* ───────────── stream normalisation */

function usageMeta(u: unknown): Partial<MessageStats> {
  const r = asRecord(u);
  if (!r) return {};
  const ptd = asRecord(r.prompt_tokens_details) ?? asRecord(r.input_tokens_details);
  const ctd = asRecord(r.completion_tokens_details) ?? asRecord(r.output_tokens_details);
  const m: Partial<MessageStats> = {};
  const put = <K extends keyof MessageStats>(k: K, v: MessageStats[K] | undefined) => {
    if (v !== undefined) m[k] = v;
  };
  put("promptTokens", asNumber(r.prompt_tokens) ?? asNumber(r.input_tokens));
  put("completionTokens", asNumber(r.completion_tokens) ?? asNumber(r.output_tokens));
  put("reasoningTokens", asNumber(ctd?.reasoning_tokens) ?? asNumber(r.reasoning_tokens));
  put("cachedTokens", asNumber(ptd?.cached_tokens) ?? asNumber(r.prompt_cache_hit_tokens) ?? asNumber(r.cached_tokens));
  put("cacheWriteTokens", asNumber(ptd?.cache_write_tokens) ?? asNumber(r.cache_creation_input_tokens));
  if (typeof r.cost === "number") m.cost = r.cost;
  return m;
}

function imageUrls(images: unknown): string[] | undefined {
  const list = asArray(images)
    .map((i) => {
      const r = asRecord(i);
      return asString(asRecord(r?.image_url)?.url) ?? asString(r?.url);
    })
    .filter((x): x is string => !!x);
  return list.length ? list : undefined;
}

function videoItems(videos: unknown): GeneratedVideo[] | undefined {
  const list: GeneratedVideo[] = [];
  for (const v of asArray(videos)) {
    if (typeof v === "string" && v) {
      list.push({ ref: v, mime: dataUrlMime(v) || "video/mp4" });
      continue;
    }
    const r = asRecord(v);
    if (!r) continue;
    const ref = asString(asRecord(r.video_url)?.url) ?? asString(r.url) ?? asString(r.ref);
    if (!ref) continue;
    const mime = asString(r.mime) ?? (dataUrlMime(ref) || "video/mp4");
    const item: GeneratedVideo = { ref, mime };
    const dur = asNumber(r.durationSec) ?? asNumber(r.duration);
    if (dur !== undefined) item.durationSec = dur;
    const poster = asString(r.posterRef) ?? asString(r.poster_url);
    if (poster) item.posterRef = poster;
    list.push(item);
  }
  return list.length ? list : undefined;
}

/** Splits Mistral-style content chunk arrays into text, thinking, and inline video parts. */
function contentChunks(content: unknown[]): { text: string; thinking: string; videos: GeneratedVideo[] } {
  let text = "";
  let thinking = "";
  const videos: GeneratedVideo[] = [];
  for (const c of content) {
    const r = asRecord(c);
    if (!r) {
      if (typeof c === "string") text += c;
      continue;
    }
    if (r.type === "thinking") {
      const t = r.thinking;
      if (typeof t === "string") thinking += t;
      else for (const x of asArray(t)) thinking += asString(asRecord(x)?.text) ?? (typeof x === "string" ? x : "");
    } else if (r.type === "video_url" || r.type === "video") {
      const url = asString(asRecord(r.video_url)?.url) ?? asString(r.url);
      if (url) videos.push({ ref: url, mime: asString(r.mime) ?? (dataUrlMime(url) || "video/mp4") });
    } else if (r.type === "text" || typeof r.text === "string") text += asString(r.text) ?? "";
  }
  return { text, thinking, videos };
}

export class OpenAIChatParser implements StreamParser {
  private tools: ToolCall[] = [];
  private splitter: ThinkTagSplitter | null;
  private hidden = "";
  private readonly fields: ("reasoning" | "reasoning_content")[];
  private readonly echo: boolean;
  private readonly salt = Math.random().toString(36).slice(2, 8);
  private readonly audioFormatHint?: string;
  private audioId?: string;
  private audioExpiresAt?: number;
  private audioTranscript = "";
  private audioChunks: Uint8Array[] = [];
  /** OpenRouter debug echo objects (raw view) */
  readonly debug: unknown[] = [];

  constructor(quirks: ProviderQuirks, audioFormatHint?: string) {
    this.splitter = quirks.thinkTags ? new ThinkTagSplitter() : null;
    this.fields = quirks.reasoningFields ?? ["reasoning", "reasoning_content"];
    this.echo = !!quirks.echoReasoningContent;
    this.audioFormatHint = audioFormatHint;
  }

  push(ev: { event?: string; data: string }): ParserOut[] {
    const data = ev.data.trim();
    if (!data || data === "[DONE]") return [];
    let j: unknown;
    try {
      j = JSON.parse(data);
    } catch {
      return [];
    }
    const r = asRecord(j);
    return r ? this.handle(r, false) : [];
  }

  /** SSE comment lines (": OPENROUTER PROCESSING") → status. */
  comment(text: string): ParserOut[] {
    const t = text.trim();
    if (/processing/i.test(t)) return [{ status: "Processing…" }];
    return [];
  }

  handle(j: Json, whole: boolean): ParserOut[] {
    if (j.error !== undefined && j.error !== null) throw errorFromObject(j, null);
    const out: ParserOut[] = [];
    if (j.debug !== undefined) this.debug.push(j.debug);
    const meta: Partial<MessageStats> = {};
    if (typeof j.model === "string") meta.model = j.model;
    if (typeof j.provider === "string") meta.provider = j.provider;
    if (typeof j.id === "string") meta.generationId = j.id;
    const usage = j.usage ?? asRecord(j.x_groq)?.usage;
    if (usage) Object.assign(meta, usageMeta(usage));
    const ch = asRecord(asArray(j.choices)[0]);
    if (ch) {
      if (typeof ch.finish_reason === "string") meta.finishReason = ch.finish_reason;
      if (typeof ch.native_finish_reason === "string") meta.nativeFinishReason = ch.native_finish_reason;
      const d = asRecord(whole ? ch.message : ch.delta) ?? asRecord(ch.delta) ?? asRecord(ch.message) ?? {};
      const delta = this.deltaFrom(d, ch, whole);
      if (Object.keys(delta).length) out.push({ delta });
    }
    if (Object.keys(meta).length) out.push({ meta });
    return out;
  }

  private deltaFrom(d: Json, ch: Json, whole: boolean): StreamDelta {
    const delta: StreamDelta = {};
    let content = "";
    let reasoning = "";
    const videos: GeneratedVideo[] = [];
    if (typeof d.content === "string") content = d.content;
    else if (Array.isArray(d.content)) {
      const c = contentChunks(d.content);
      content = c.text;
      reasoning += c.thinking;
      if (c.videos.length) videos.push(...c.videos);
    }
    if (typeof d.refusal === "string" && d.refusal) content += d.refusal;
    if (content && this.splitter) {
      const s = this.splitter.push(content);
      content = s.content;
      reasoning += s.reasoning;
    }
    for (const f of this.fields) {
      const v = d[f];
      if (typeof v === "string" && v) {
        reasoning += v;
        if (this.echo && f === "reasoning_content") this.hidden += v;
        break;
      }
    }
    const aud = asRecord(d.audio);
    if (aud) {
      const id = asString(aud.id);
      const expiresAt = asNumber(aud.expires_at);
      const transcript = asString(aud.transcript);
      const data = asString(aud.data);
      if (whole) {
        if (!content && transcript) content = transcript;
        if (data) {
          let ref: string;
          let mime: string;
          if (data.startsWith("data:") || data.startsWith("http://") || data.startsWith("https://")) {
            ref = data;
            mime = dataUrlMime(data) || "audio/wav";
          } else {
            const bytes = base64ToBytes(data);
            const magic = detectAudioMagic(bytes);
            if (!magic && (this.audioFormatHint === "pcm16" || this.audioFormatHint === "pcm")) {
              const wav = pcm16ToWavBytes(bytes, 24000, 1);
              mime = "audio/wav";
              ref = `data:audio/wav;base64,${bytesToBase64(wav)}`;
            } else {
              mime = magic ?? detectAudioMime(bytes, this.audioFormatHint);
              ref = `data:${mime};base64,${data}`;
            }
          }
          const clip: GeneratedAudio = { ref, mime };
          if (transcript) clip.transcript = transcript;
          if (id) clip.id = id;
          if (expiresAt !== undefined) clip.expiresAt = expiresAt;
          delta.audio = [clip];
        }
      } else {
        if (id) this.audioId = id;
        if (expiresAt !== undefined) this.audioExpiresAt = expiresAt;
        if (transcript) {
          this.audioTranscript += transcript;
          if (!content) content += transcript;
        }
        if (data) {
          const bytes = base64ToBytes(data);
          if (bytes.length) this.audioChunks.push(bytes);
        }
      }
    }
    if (content) delta.content = content;
    if (reasoning) delta.reasoning = reasoning;
    if (Array.isArray(d.reasoning_details) && d.reasoning_details.length) {
      const details = tagDetails(d.reasoning_details, "unknown");
      if (details.length) delta.reasoningDetails = details;
    }
    const imgs = imageUrls(d.images);
    if (imgs) delta.images = imgs;
    const vids = videoItems(d.videos);
    if (vids) videos.push(...vids);
    if (videos.length) delta.videos = videos;
    if (Array.isArray(d.annotations) && d.annotations.length) delta.annotations = d.annotations as Annotation[];
    const lp = asRecord(ch.logprobs);
    if (lp && Array.isArray(lp.content) && lp.content.length) delta.logprobs = lp.content as TokenLogprob[];
    if (Array.isArray(d.tool_calls) && d.tool_calls.length) {
      this.accumulateTools(d.tool_calls);
      delta.toolCalls = this.snapshotTools();
    }
    return delta;
  }

  private accumulateTools(list: unknown[]): void {
    for (const raw of list) {
      const tc = asRecord(raw);
      if (!tc) continue;
      let i = typeof tc.index === "number" ? tc.index : this.tools.length;
      const id = asString(tc.id);
      const existing = this.tools[i];
      // servers that reuse index 0 (or omit it) for distinct complete calls
      if (existing && id && existing.id && id !== existing.id) i = this.tools.length;
      const t = (this.tools[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
      if (id) t.id = id;
      const fn = asRecord(tc.function);
      const name = asString(fn?.name);
      if (name && name !== t.function.name) t.function.name = t.function.name ? t.function.name + name : name;
      const args = fn?.arguments;
      if (typeof args === "string") t.function.arguments += args;
      else if (args && typeof args === "object") t.function.arguments = JSON.stringify(args);
      const extra = asRecord(tc.extra_content);
      if (extra) t.extra = { ...(t.extra ?? {}), extra_content: extra };
    }
  }

  private snapshotTools(): ToolCall[] {
    const out: ToolCall[] = [];
    this.tools.forEach((t, i) => {
      if (!t) return;
      const copy: ToolCall = { id: t.id || `call_${this.salt}_${i}`, type: "function", function: { ...t.function } };
      if (t.extra) copy.extra = { ...t.extra };
      out.push(copy);
    });
    return out;
  }

  end(): ParserOut[] {
    const out: ParserOut[] = [];
    if (this.splitter) {
      const s = this.splitter.end();
      const delta: StreamDelta = {};
      if (s.content) delta.content = s.content;
      if (s.reasoning) delta.reasoning = s.reasoning;
      if (Object.keys(delta).length) out.push({ delta });
    }
    if (this.echo && this.hidden) {
      out.push({ delta: { reasoningDetails: [{ type: "reasoning.text", text: this.hidden, format: "deepseek-reasoning-content" }] } });
      this.hidden = "";
    }
    if (this.audioChunks.length) {
      const pcm = concatBytes(this.audioChunks);
      this.audioChunks = [];
      const wav = pcm16ToWavBytes(pcm, 24000, 1);
      const clip: GeneratedAudio = { ref: `data:audio/wav;base64,${bytesToBase64(wav)}`, mime: "audio/wav" };
      if (this.audioTranscript) clip.transcript = this.audioTranscript;
      if (this.audioId) clip.id = this.audioId;
      if (this.audioExpiresAt !== undefined) clip.expiresAt = this.audioExpiresAt;
      out.push({ delta: { audio: [clip] } });
    }
    return out;
  }
}

function createParser(req: ChatRequest): OpenAIChatParser {
  return new OpenAIChatParser(targetFor(req).quirks, req.params.audio?.format);
}

function parseResponse(json: unknown, req: ChatRequest): ParserOut[] {
  const r = asRecord(json);
  if (!r) return [];
  const p = createParser(req);
  const out = p.handle(r, true);
  return [...out, ...p.end()];
}

export const openaiChatAdapter: DialectAdapter = {
  dialect: "openai-chat",
  buildRequest,
  createParser,
  parseResponse,
  parseError: (status, body, headers) => errorFromHttp(status, body, headers),
};
