// Gemini native dialect: models/{id}:streamGenerateContent?alt=sse (providers.md §5.1–§5.3).
// Thought parts → reasoning, thoughtSignature round-trip on function-call parts (ToolCall.extra.thoughtSignature)
// and text parts (a google-gemini-v1 reasoning detail), functionCall / functionResponse, inline images, grounding
// (Google Search) → url citations, thinkingConfig per generation (thinkingLevel on Gemini 3+, thinkingBudget on 2.5).
import type { Annotation, ChatMessage, GeneratedAudio, GeneratedVideo, MessageStats, ReasoningDetail, StreamDelta, TokenLogprob, ToolCall } from "../../core/types";
import { deepMerge, isPlainObject } from "../../params/state";
import { errorFromHttp, errorFromObject } from "../errors";
import { clampEffort, messageProviderId } from "../reasoning";
import { sanitizeSchema } from "../toolschema";
import { ProviderError, type ChatRequest, type DialectAdapter, type ParserOut, type ProviderContext, type StreamParser, type WireRequest } from "../types";
import { asArray, asNumber, asRecord, asString, dataUrlBase64, dataUrlMime, joinUrl, redactForDebug } from "../util";
import { base64ToBytes, bytesToBase64, pcm16ToWavBytes } from "./_media";

type Json = Record<string, unknown>;

export const GEMINI_FORMAT = "google-gemini-v1" as const;
/** id of the detail holding a thought signature that arrived on a text part */
export const TEXT_SIGNATURE_ID = "gemini:text";
/** documented placeholder for function calls that have no signature (history from another provider) */
export const SKIP_SIGNATURE = "skip_thought_signature_validator";

/* ───────────────────────── model facts */

export interface GeminiProfile {
  /** Gemini 3 and later: thinkingLevel; signatures validated on function calls */
  gen3: boolean;
  /** Gemini 2.5: thinkingBudget */
  gen25: boolean;
  thinks: boolean;
  levels: string[];
  canDisable: boolean;
  maxBudget: number;
}

export function geminiProfile(modelId: string): GeminiProfile {
  const s = modelId.toLowerCase();
  const m = /gemini-(\d+)(?:\.(\d+))?/.exec(s);
  const major = m ? Number(m[1]) : 0;
  const minor = m && m[2] ? Number(m[2]) : 0;
  const gen3 = major >= 3;
  const gen25 = major === 2 && minor >= 5;
  const thinks = (gen3 || gen25) && !/tts|embedding|native-audio/.test(s);
  const flash = /flash/.test(s);
  let levels = ["low", "medium", "high"];
  if (gen3 && flash) levels = ["minimal", "low", "medium", "high"];
  else if (/gemini-3-pro/.test(s)) levels = ["low", "high"];
  return { gen3, gen25, thinks, levels, canDisable: gen25 && flash, maxBudget: flash ? 24_576 : 32_768 };
}

const BUDGET: Record<string, number> = { minimal: 512, low: 1024, medium: 8192, high: 24_576, xhigh: 32_768, max: 32_768 };

function budgetToLevel(b: number): string {
  if (b <= 1024) return "low";
  if (b <= 8192) return "medium";
  return "high";
}

function pushDrop(req: ChatRequest, key: string, reason: string): void {
  if (!req.dropped.some((d) => d.key === key)) req.dropped.push({ key, reason });
}

/* ───────────────────────── history → contents */

interface Content {
  role: "user" | "model";
  parts: Json[];
}

function textFile(name: string, text: string): string {
  return `\n\n<file name="${name}">\n${text}\n</file>`;
}

function inline(url: string, mimeHint: string): Json | null {
  if (!url.startsWith("data:")) return null;
  const mime = dataUrlMime(url) || mimeHint;
  return { inlineData: { mimeType: mime, data: dataUrlBase64(url) } };
}

function userParts(m: ChatMessage): Json[] {
  let text = m.content ?? "";
  const media: Json[] = [];
  const notes: string[] = [];
  for (const a of m.attachments ?? []) {
    if (a.kind === "text") {
      text += textFile(a.name, a.text ?? "");
      continue;
    }
    const mimeHint = a.mime || (a.kind === "video" ? "video/mp4" : a.kind === "audio" ? "audio/wav" : "application/octet-stream");
    const part = a.dataUrl ? inline(a.dataUrl, mimeHint) : null;
    if (part) media.push(part);
    else if (a.kind === "pdf" && a.text) text += textFile(a.name, a.text);
    else notes.push(`[${a.kind === "image" ? "Image" : a.kind === "pdf" ? "PDF" : a.kind === "video" ? "Video" : "Audio"} "${a.name}" could not be loaded]`);
  }
  if (notes.length) text += `${text ? "\n\n" : ""}${notes.join("\n")}`;
  const parts = [...media];
  if (text.trim()) parts.push({ text });
  if (!parts.length) parts.push({ text: "(empty message)" });
  return parts;
}

function parseArgs(args: string): Json {
  const t = args?.trim();
  if (!t) return {};
  try {
    const v = JSON.parse(t);
    return isPlainObject(v) ? v : { value: v };
  } catch {
    return { _raw: t };
  }
}

/** Thought signature stored on a tool call: native (extra.thoughtSignature) or from the OpenAI-compat endpoint. */
export function callSignature(tc: ToolCall): string | undefined {
  const native = asString(tc.extra?.thoughtSignature);
  if (native) return native;
  const google = asRecord(asRecord(asRecord(tc.extra?.extra_content)?.google));
  return asString(google?.thought_signature);
}

function modelParts(m: ChatMessage, req: ChatRequest, gen3: boolean): Json[] {
  const same = messageProviderId(m) === req.providerId;
  const parts: Json[] = [];
  if (m.content?.trim()) {
    const part: Json = { text: m.content };
    if (same) {
      const sig = (m.reasoningDetails ?? []).find((d) => d.type === "reasoning.encrypted" && d.format === GEMINI_FORMAT && d.id === TEXT_SIGNATURE_ID);
      if (sig && sig.type === "reasoning.encrypted") part.thoughtSignature = sig.data;
    }
    parts.push(part);
  }
  let first = true;
  for (const tc of m.toolCalls ?? []) {
    const fc: Json = { name: tc.function.name, args: parseArgs(tc.function.arguments) };
    const nativeId = asString(tc.extra?.geminiId);
    if (nativeId && same) fc.id = nativeId;
    const part: Json = { functionCall: fc };
    const sig = same ? callSignature(tc) : undefined;
    if (sig) part.thoughtSignature = sig;
    else if (gen3 && first) part.thoughtSignature = SKIP_SIGNATURE;
    first = false;
    parts.push(part);
  }
  return parts;
}

function toolText(m: ChatMessage): string {
  const c = m.content ?? "";
  if ((m.toolStatus === "denied" || m.toolStatus === "cancelled") && !c.trim()) return `The tool call was ${m.toolStatus}.`;
  return c || "(no output)";
}

/** Canonical history → Gemini contents (+ system instruction text). */
export function toGeminiContents(req: ChatRequest, gen3: boolean): { contents: Content[]; system: string } {
  const contents: Content[] = [];
  const sys: string[] = [];
  if (req.system.trim()) sys.push(req.system);
  const push = (role: Content["role"], parts: Json[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };
  let pending: { id: string; name: string; geminiId?: string }[] = [];
  let responses: Json[] = [];
  let images: Json[] = [];
  const answered = new Set<string>();
  const flush = () => {
    if (!pending.length) return;
    for (const c of pending) {
      if (answered.has(c.id)) continue;
      const fr: Json = { name: c.name, response: { error: "No result: this tool call was cancelled or not answered." } };
      if (c.geminiId) fr.id = c.geminiId;
      responses.push({ functionResponse: fr });
    }
    push("user", [...responses, ...images]);
    pending = [];
    responses = [];
    images = [];
    answered.clear();
  };
  for (const m of req.messages) {
    if (m.role === "tool") {
      const call = pending.find((c) => c.id === m.toolCallId);
      if (!call || answered.has(call.id)) continue;
      answered.add(call.id);
      const text = toolText(m);
      const fr: Json = { name: call.name, response: m.toolStatus === "error" ? { error: text } : { content: text } };
      if (call.geminiId) fr.id = call.geminiId;
      responses.push({ functionResponse: fr });
      for (const url of m.toolImages ?? []) {
        const part = inline(url, "image/png");
        if (part) images.push(part);
      }
      continue;
    }
    flush();
    if (m.role === "assistant") {
      const parts = modelParts(m, req, gen3);
      if (!parts.length) continue;
      push("model", parts);
      const same = messageProviderId(m) === req.providerId;
      pending = (m.toolCalls ?? []).map((tc) => {
        const geminiId = same ? asString(tc.extra?.geminiId) : undefined;
        return geminiId ? { id: tc.id, name: tc.function.name, geminiId } : { id: tc.id, name: tc.function.name };
      });
      continue;
    }
    if (m.role === "user") {
      push("user", userParts(m));
      continue;
    }
    if (m.content?.trim()) sys.push(m.content);
  }
  flush();
  if (contents.length && contents[0].role !== "user") contents.unshift({ role: "user", parts: [{ text: "(conversation continues)" }] });
  if (!contents.length) contents.push({ role: "user", parts: [{ text: "(empty message)" }] });
  return { contents, system: sys.join("\n\n") };
}

/* ───────────────────────── request */

function functionDeclaration(t: ChatRequest["tools"][number]): Json {
  const fd: Json = { name: t.name };
  if (t.description) fd.description = t.description;
  const schema = sanitizeSchema(t.parameters, "gemini") as Json;
  const props = asRecord(schema.properties);
  if (schema.type !== "object" || (props && Object.keys(props).length) || !props) fd.parameters = schema;
  if (schema.type === "object" && props && !Object.keys(props).length) delete fd.parameters;
  return fd;
}

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const prof = geminiProfile(req.modelId);
  const p = req.params;
  const { contents, system } = toGeminiContents(req, prof.gen3);
  const body: Json = { contents };
  if (system) body.systemInstruction = { parts: [{ text: system }] };

  const gc: Json = {};
  if (p.temperature !== undefined) gc.temperature = p.temperature;
  if (p.topP !== undefined) gc.topP = p.topP;
  if (p.topK !== undefined) gc.topK = Math.round(p.topK);
  if (p.maxTokens !== undefined) gc.maxOutputTokens = Math.round(p.maxTokens);
  if (p.stop?.length) gc.stopSequences = p.stop.slice(0, 5);
  if (p.seed !== undefined) gc.seed = p.seed;
  if (p.presencePenalty !== undefined) gc.presencePenalty = p.presencePenalty;
  if (p.frequencyPenalty !== undefined) gc.frequencyPenalty = p.frequencyPenalty;
  if (p.logprobs) {
    gc.responseLogprobs = true;
    if (p.topLogprobs !== undefined) gc.logprobs = p.topLogprobs;
  }
  const rf = p.responseFormat;
  if (rf) {
    gc.responseMimeType = "application/json";
    if (rf.type === "json_schema") gc.responseJsonSchema = rf.schema;
  }
  if (p.modalities?.length) gc.responseModalities = p.modalities.map((x) => x.toUpperCase());
  if (p.imageConfig) {
    const ic: Json = {};
    if (p.imageConfig.aspectRatio) ic.aspectRatio = p.imageConfig.aspectRatio;
    if (p.imageConfig.imageSize) ic.imageSize = p.imageConfig.imageSize;
    if (Object.keys(ic).length) gc.imageConfig = ic;
  }

  // thinking
  const r = p.reasoning;
  const capsThink = req.model && req.model.caps.source !== "default" ? req.model.caps.reasoning !== null : undefined;
  const thinks = capsThink ?? prof.thinks;
  if (thinks || r) {
    const tc: Json = {};
    const off = !!r && (r.enabled === false || r.effort === "none");
    if (prof.gen3 || (!prof.gen25 && !prof.gen3 && r?.effort)) {
      if (off) {
        tc.thinkingLevel = prof.levels[0];
        pushDrop(req, "reasoning.enabled", `Gemini 3 always thinks; "${prof.levels[0]}" is used instead`);
      } else if (r?.effort) tc.thinkingLevel = clampEffort(r.effort, prof.levels);
      else if (r?.budgetTokens !== undefined) tc.thinkingLevel = clampEffort(budgetToLevel(r.budgetTokens), prof.levels);
    } else if (prof.gen25 || r) {
      if (off) {
        if (prof.canDisable) tc.thinkingBudget = 0;
        else {
          tc.thinkingBudget = 128;
          pushDrop(req, "reasoning.enabled", "This model can't turn thinking off; the smallest budget is used");
        }
      } else if (r?.budgetTokens !== undefined) tc.thinkingBudget = Math.min(prof.maxBudget, Math.max(0, Math.round(r.budgetTokens)));
      else if (r?.effort) tc.thinkingBudget = Math.min(prof.maxBudget, BUDGET[r.effort] ?? 8192);
      else if (r?.enabled === true) tc.thinkingBudget = -1;
    }
    if (!(off && tc.thinkingBudget === 0)) tc.includeThoughts = !r?.exclude;
    if (Object.keys(tc).length) gc.thinkingConfig = tc;
  }
  if (Object.keys(gc).length) body.generationConfig = gc;

  // tools
  const tools: Json[] = [];
  if (req.tools.length) tools.push({ functionDeclarations: req.tools.map(functionDeclaration) });
  if (p.webSearch?.enabled) {
    if (req.tools.length && !prof.gen3) pushDrop(req, "web", "Gemini 2.x can't combine Google Search with function calling");
    else tools.push({ googleSearch: {} });
  }
  if (tools.length) body.tools = tools;
  if (req.tools.length && p.toolChoice !== undefined) {
    const tcv = p.toolChoice;
    const fcc: Json =
      tcv === "auto" ? { mode: "AUTO" } : tcv === "none" ? { mode: "NONE" } : tcv === "required" ? { mode: "ANY" } : { mode: "ANY", allowedFunctionNames: [tcv.name] };
    body.toolConfig = { functionCallingConfig: fcc };
  }
  if (p.user) pushDrop(req, "user", "Gemini has no user field");
  if (p.serviceTier) pushDrop(req, "service_tier", "Gemini has no service tier");

  // passthrough: Google group options arrive as extra_body.google.* (shared with the compat endpoint)
  const google = asRecord(asRecord(req.passthrough.extra_body)?.google);
  if (google) {
    if (Array.isArray(google.safety_settings)) body.safetySettings = google.safety_settings;
    if (typeof google.cached_content === "string" && google.cached_content) body.cachedContent = google.cached_content;
  }
  const pt: Json = {};
  for (const [k, v] of Object.entries(req.passthrough)) if (!k.startsWith("$") && k !== "extra_body") pt[k] = v;
  deepMerge(body, pt);
  deepMerge(body, req.extraBody);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: req.stream ? "text/event-stream" : "application/json",
    ...(ctx.def.staticHeaders ?? {}),
    ...(ctx.cfg.headers ?? {}),
  };
  const extra = req.passthrough.$headers;
  if (isPlainObject(extra)) for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== "") headers[k] = String(v);

  const model = req.modelId.replace(/^models\//, "");
  const base = joinUrl(ctx.baseUrl, ctx.def.paths.gemini ?? "/models");
  const url = `${base}/${model}:${req.stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
  // the native API takes the key in x-goog-api-key (Bearer is for OAuth tokens)
  const style = ctx.def.auth.type === "none" ? ctx.def.auth : ({ type: "header", name: "x-goog-api-key" } as const);
  return {
    url,
    method: "POST",
    headers,
    body: JSON.stringify(body),
    framing: "sse",
    auth: { providerId: ctx.cfg.id, style },
    debugBody: redactForDebug(body),
  };
}

/* ───────────────────────── stream normalisation */

const FINISH: Record<string, string> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  BLOCKLIST: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  SPII: "content_filter",
  IMAGE_SAFETY: "content_filter",
  IMAGE_PROHIBITED_CONTENT: "content_filter",
  MALFORMED_FUNCTION_CALL: "error",
  UNEXPECTED_TOOL_CALL: "error",
};

function logprobsOf(r: Json | undefined): TokenLogprob[] | undefined {
  const chosen = asArray(r?.chosenCandidates);
  if (!chosen.length) return undefined;
  const tops = asArray(r?.topCandidates);
  return chosen.map((c, i) => {
    const cr = asRecord(c) ?? {};
    const lp: TokenLogprob = { token: asString(cr.token) ?? "", logprob: asNumber(cr.logProbability) ?? 0 };
    const top = asArray(asRecord(tops[i])?.candidates).map((t) => {
      const tr = asRecord(t) ?? {};
      return { token: asString(tr.token) ?? "", logprob: asNumber(tr.logProbability) ?? 0 };
    });
    if (top.length) lp.top_logprobs = top;
    return lp;
  });
}

export class GeminiParser implements StreamParser {
  private calls: ToolCall[] = [];
  private textSignature: string | null = null;
  private finish: string | null = null;
  private seenAny = false;
  private urls = new Set<string>();
  private readonly salt = Math.random().toString(36).slice(2, 8);

  push(ev: { event?: string; data: string }): ParserOut[] {
    const data = ev.data.trim();
    if (!data || data === "[DONE]") return [];
    let j: unknown;
    try {
      j = JSON.parse(data);
    } catch {
      return [];
    }
    if (Array.isArray(j)) return j.flatMap((x) => (asRecord(x) ? this.handle(asRecord(x)!) : []));
    const r = asRecord(j);
    return r ? this.handle(r) : [];
  }

  handle(j: Json): ParserOut[] {
    if (j.error) throw errorFromObject(j, null);
    this.seenAny = true;
    const out: ParserOut[] = [];
    const meta: Partial<MessageStats> = {};
    const model = asString(j.modelVersion);
    if (model) meta.model = model;
    const rid = asString(j.responseId);
    if (rid) meta.generationId = rid;
    const um = asRecord(j.usageMetadata);
    if (um) {
      const prompt = asNumber(um.promptTokenCount);
      const cand = asNumber(um.candidatesTokenCount);
      const thoughts = asNumber(um.thoughtsTokenCount);
      const cached = asNumber(um.cachedContentTokenCount);
      const toolPrompt = asNumber(um.toolUsePromptTokenCount);
      if (prompt !== undefined) meta.promptTokens = prompt + (toolPrompt ?? 0);
      if (cand !== undefined || thoughts !== undefined) meta.completionTokens = (cand ?? 0) + (thoughts ?? 0);
      if (thoughts !== undefined) meta.reasoningTokens = thoughts;
      if (cached !== undefined) meta.cachedTokens = cached;
    }
    const block = asString(asRecord(j.promptFeedback)?.blockReason);
    if (block) {
      this.finish = "content_filter";
      meta.finishReason = "content_filter";
      meta.nativeFinishReason = block;
      out.push({ delta: { content: `_Gemini blocked this prompt (${block.toLowerCase()})._` } });
    }
    const cand = asRecord(asArray(j.candidates)[0]);
    if (cand) {
      const delta: StreamDelta = {};
      let content = "";
      let reasoning = "";
      const images: string[] = [];
      const audio: GeneratedAudio[] = [];
      const videos: GeneratedVideo[] = [];
      let toolsChanged = false;
      for (const raw of asArray(asRecord(cand.content)?.parts)) {
        const part = asRecord(raw);
        if (!part) continue;
        const sig = asString(part.thoughtSignature);
        const fc = asRecord(part.functionCall);
        if (fc) {
          const n = this.calls.length;
          const nativeId = asString(fc.id);
          const call: ToolCall = {
            id: nativeId || `call_${this.salt}_${n}`,
            type: "function",
            function: { name: asString(fc.name) ?? "", arguments: JSON.stringify(asRecord(fc.args) ?? {}) },
          };
          const extra: Record<string, unknown> = {};
          if (sig) extra.thoughtSignature = sig;
          if (nativeId) extra.geminiId = nativeId;
          if (Object.keys(extra).length) call.extra = extra;
          this.calls.push(call);
          toolsChanged = true;
          continue;
        }
        if (sig) this.textSignature = sig;
        const text = asString(part.text);
        if (text) {
          if (part.thought === true) reasoning += text;
          else content += text;
        }
        const inlineData = asRecord(part.inlineData);
        if (inlineData && part.thought !== true) {
          const mime = asString(inlineData.mimeType) ?? "image/png";
          const data = asString(inlineData.data);
          if (data) {
            const lower = mime.toLowerCase();
            if (lower.startsWith("image/")) images.push(`data:${mime};base64,${data}`);
            else if (lower.startsWith("audio/")) {
              if (lower.includes("audio/l16") || lower.includes("pcm")) {
                const rateMatch = /rate=(\d+)/i.exec(mime);
                const rate = rateMatch ? Number(rateMatch[1]) : 24000;
                const wav = pcm16ToWavBytes(base64ToBytes(data), rate, 1);
                audio.push({ ref: `data:audio/wav;base64,${bytesToBase64(wav)}`, mime: "audio/wav" });
              } else {
                audio.push({ ref: `data:${mime};base64,${data}`, mime });
              }
            } else if (lower.startsWith("video/")) {
              videos.push({ ref: `data:${mime};base64,${data}`, mime });
            }
          }
        }
        const code = asRecord(part.executableCode);
        if (code) content += `\n\`\`\`${(asString(code.language) ?? "").toLowerCase()}\n${asString(code.code) ?? ""}\n\`\`\`\n`;
        const result = asRecord(part.codeExecutionResult);
        if (result) content += `\n\`\`\`\n${asString(result.output) ?? ""}\n\`\`\`\n`;
      }
      if (content) delta.content = content;
      if (reasoning) delta.reasoning = reasoning;
      if (images.length) delta.images = images;
      if (audio.length) delta.audio = audio;
      if (videos.length) delta.videos = videos;
      if (toolsChanged) delta.toolCalls = this.calls.map((c) => ({ ...c, function: { ...c.function }, ...(c.extra ? { extra: { ...c.extra } } : {}) }));
      const lp = logprobsOf(asRecord(cand.logprobsResult));
      if (lp) delta.logprobs = lp;
      const anns: Annotation[] = [];
      for (const ch of asArray(asRecord(cand.groundingMetadata)?.groundingChunks)) {
        const web = asRecord(asRecord(ch)?.web);
        const uri = asString(web?.uri);
        if (!uri || this.urls.has(uri)) continue;
        this.urls.add(uri);
        const uc: NonNullable<Annotation["url_citation"]> = { url: uri };
        const title = asString(web?.title);
        if (title) uc.title = title;
        anns.push({ type: "url_citation", url_citation: uc });
      }
      if (anns.length) delta.annotations = anns;
      if (Object.keys(delta).length) out.push({ delta });
      const fr = asString(cand.finishReason);
      if (fr) {
        this.finish = fr;
        meta.nativeFinishReason = fr;
        meta.finishReason = fr === "STOP" && this.calls.length ? "tool_calls" : FINISH[fr] ?? fr.toLowerCase();
      }
    }
    if (Object.keys(meta).length) out.push({ meta });
    return out;
  }

  end(): ParserOut[] {
    if (!this.seenAny) throw new ProviderError("Gemini sent an empty response.", null, "server", true, null);
    if (!this.finish) throw new ProviderError("The response ended before the model finished (connection dropped).", null, "network", true, null);
    if (!this.textSignature) return [];
    const d: ReasoningDetail = { type: "reasoning.encrypted", data: this.textSignature, format: GEMINI_FORMAT, id: TEXT_SIGNATURE_ID };
    this.textSignature = null;
    return [{ delta: { reasoningDetails: [d] } }];
  }
}

function createParser(): GeminiParser {
  return new GeminiParser();
}

function parseResponse(json: unknown): ParserOut[] {
  const p = new GeminiParser();
  const items = Array.isArray(json) ? json : [json];
  const out: ParserOut[] = [];
  for (const it of items) {
    const r = asRecord(it);
    if (r) out.push(...p.handle(r));
  }
  return [...out, ...p.end()];
}

export const geminiAdapter: DialectAdapter = {
  dialect: "gemini",
  buildRequest,
  createParser,
  parseResponse,
  parseError: (status, body, headers) => errorFromHttp(status, body, headers),
};

export { buildRequest as buildGeminiRequest };
