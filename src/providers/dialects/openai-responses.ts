// OpenAI Responses API dialect (OpenAI default, xAI default, LM Studio 0.3.29+, OpenRouter beta).
// providers.md §5.1–§5.3: stateless requests (`store:false`) that carry encrypted reasoning items forward
// (`include:["reasoning.encrypted_content"]`), function_call / function_call_output items, url citations,
// web search, incomplete / failed responses.
import type { Annotation, ChatMessage, MessageStats, ProviderKind, ReasoningDetail, ReasoningFormat, StreamDelta, TokenLogprob, ToolCall } from "../../core/types";
import { deepMerge, isPlainObject } from "../../params/state";
import { errorFromHttp, errorFromObject } from "../errors";
import { resolveProvider } from "../lookup";
import { clampEffort, filterReasoningDetails } from "../reasoning";
import { sanitizeSchema } from "../toolschema";
import { ProviderError, type ChatRequest, type DialectAdapter, type ParserOut, type ProviderContext, type StreamParser, type WireRequest } from "../types";
import { asArray, asNumber, asRecord, asString, joinUrl, redactForDebug } from "../util";

type Json = Record<string, unknown>;

const TOOL_SNAPSHOT_STEP = 2048;

/* ───────────────────────── provider specifics */

function formatFor(kind: ProviderKind): ReasoningFormat {
  return kind === "xai" ? "xai-responses-v1" : "openai-responses-v1";
}

/** Reasoning-effort values a Grok model accepts (docs.x.ai reasoning guide, Dec 2026); null = don't send effort. */
export function grokEfforts(modelId: string): string[] | null {
  const s = modelId.toLowerCase();
  if (/grok-3-mini/.test(s)) return ["low", "high"];
  const m = /grok-(\d+)(?:[.-](\d+))?/.exec(s);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = m[2] ? Number(m[2]) : 0;
  if (/multi-agent|non-reasoning/.test(s)) return null;
  if (major > 4) return ["low", "medium", "high", "xhigh"];
  if (major < 4) return null;
  if (minor >= 6 && minor < 10) return ["low", "medium", "high", "xhigh"];
  if (minor === 5) return ["low", "medium", "high"];
  if (minor === 3) return ["none", "low", "medium"];
  return null;
}

function isReasoningModel(req: ChatRequest, kind: ProviderKind): boolean {
  const caps = req.model?.caps;
  if (caps && caps.source !== "default") return caps.reasoning !== null;
  if (kind === "xai") return grokEfforts(req.modelId) !== null || /grok-[4-9]/i.test(req.modelId);
  return /^(o\d|gpt-5|gpt-oss)/i.test(req.modelId) || !!req.params.reasoning;
}

function pushDrop(req: ChatRequest, key: string, reason: string): void {
  if (!req.dropped.some((d) => d.key === key)) req.dropped.push({ key, reason });
}

function bodyPassthrough(pt: Record<string, unknown>): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(pt)) if (!k.startsWith("$")) out[k] = v;
  return out;
}

/* ───────────────────────── history → input items */

function textFile(name: string, text: string): string {
  return `\n\n<file name="${name}">\n${text}\n</file>`;
}

function userContent(m: ChatMessage, kind: ProviderKind): Json[] {
  let text = m.content ?? "";
  const media: Json[] = [];
  const notes: string[] = [];
  for (const a of m.attachments ?? []) {
    if (a.kind === "text") {
      text += textFile(a.name, a.text ?? "");
      continue;
    }
    const url = a.dataUrl ?? "";
    if (a.kind === "image") {
      if (/^(data:|https?:)/.test(url)) media.push({ type: "input_image", image_url: url, detail: "auto" });
      else notes.push(`[Image "${a.name}" could not be loaded]`);
    } else if (a.kind === "pdf") {
      if (url.startsWith("data:") && kind !== "lmstudio") media.push({ type: "input_file", filename: a.name, file_data: url });
      else if (a.text) text += textFile(a.name, a.text);
      else notes.push(`[PDF "${a.name}" not sent: this provider can't read PDFs]`);
    } else if (a.kind === "audio") {
      notes.push(`[Audio "${a.name}" not sent: this API can't take audio input]`);
    }
  }
  if (notes.length) text += `${text ? "\n\n" : ""}${notes.join("\n")}`;
  const out: Json[] = [];
  if (text.trim() || !media.length) out.push({ type: "input_text", text: text || " " });
  out.push(...media);
  return out;
}

function toolOutputText(m: ChatMessage): string {
  const c = m.content ?? "";
  if (m.toolStatus === "error" && c && !/^error/i.test(c)) return `Error: ${c}`;
  if ((m.toolStatus === "denied" || m.toolStatus === "cancelled") && !c.trim()) return `The tool call was ${m.toolStatus}.`;
  return c || "(no output)";
}

/** Reasoning items of an assistant message that this provider can take back (same provider, our format, has data). */
function reasoningItems(m: ChatMessage, req: ChatRequest, format: ReasoningFormat): Json[] {
  const out: Json[] = [];
  for (const d of filterReasoningDetails(m, req.providerId)) {
    if (d.type !== "reasoning.encrypted" || d.format !== format || !d.data) continue;
    const item: Json = { type: "reasoning", summary: [], encrypted_content: d.data };
    if (d.id) item.id = d.id;
    out.push(item);
  }
  return out;
}

export interface ResponsesInput {
  input: Json[];
  instructions: string;
}

/** Canonical history → Responses `input` items (+ `instructions`). */
export function toResponsesInput(req: ChatRequest, kind: ProviderKind): ResponsesInput {
  const format = formatFor(kind);
  const input: Json[] = [];
  const sys: string[] = [];
  if (req.system.trim()) sys.push(req.system);
  const arrayOutputs = kind === "openai";
  let pending: string[] = [];
  const answered = new Set<string>();
  let images: { label: string; url: string }[] = [];
  const flushCalls = () => {
    for (const id of pending) if (!answered.has(id)) input.push({ type: "function_call_output", call_id: id, output: "No result: this tool call was cancelled or not answered." });
    pending = [];
    answered.clear();
    if (images.length) {
      input.push({
        role: "user",
        content: [{ type: "input_text", text: `[Images returned by tools: ${images.map((i) => i.label).join(", ")}]` }, ...images.map((i) => ({ type: "input_image", image_url: i.url, detail: "auto" }))],
      });
      images = [];
    }
  };
  for (const m of req.messages) {
    if (m.role === "tool") {
      const id = m.toolCallId ?? "";
      if (!pending.includes(id) || answered.has(id)) continue;
      answered.add(id);
      const text = toolOutputText(m);
      const imgs = (m.toolImages ?? []).filter((u) => /^(data:|https?:)/.test(u));
      if (imgs.length && arrayOutputs) {
        input.push({ type: "function_call_output", call_id: id, output: [{ type: "input_text", text }, ...imgs.map((u) => ({ type: "input_image", image_url: u, detail: "auto" }))] });
      } else {
        input.push({ type: "function_call_output", call_id: id, output: text });
        for (const u of imgs) images.push({ label: m.toolName ?? "tool", url: u });
      }
      continue;
    }
    flushCalls();
    if (m.role === "assistant") {
      input.push(...reasoningItems(m, req, format));
      if (m.content?.trim()) input.push({ role: "assistant", content: m.content });
      for (const tc of m.toolCalls ?? []) {
        input.push({ type: "function_call", call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments || "{}" });
        pending.push(tc.id);
      }
      continue;
    }
    if (m.role === "user") {
      input.push({ role: "user", content: userContent(m, kind) });
      continue;
    }
    if (m.content?.trim()) sys.push(m.content);
  }
  flushCalls();
  return { input, instructions: sys.join("\n\n") };
}

/* ───────────────────────── request */

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const kind = ctx.def.kind;
  const p = req.params;
  const { input, instructions } = toResponsesInput(req, kind);
  const reasoningModel = isReasoningModel(req, kind);
  const body: Json = { model: req.modelId, input };
  if (instructions) body.instructions = instructions;
  body.store = false;
  if (req.stream) body.stream = true;
  const include = new Set<string>();

  if (p.maxTokens !== undefined) body.max_output_tokens = Math.max(16, Math.round(p.maxTokens));
  if (p.temperature !== undefined) body.temperature = p.temperature;
  if (p.topP !== undefined) body.top_p = p.topP;
  if (p.stop?.length) pushDrop(req, "stop", "The Responses API has no stop sequences");
  if (kind === "xai") {
    if (p.frequencyPenalty !== undefined) pushDrop(req, "frequency_penalty", "Not accepted by xAI's Responses API");
    if (p.presencePenalty !== undefined) pushDrop(req, "presence_penalty", "Not accepted by xAI's Responses API");
    if (p.seed !== undefined) body.seed = p.seed;
  }

  // reasoning
  const r = p.reasoning;
  const reasoning: Json = {};
  if (r) {
    const off = r.enabled === false || r.effort === "none";
    const allowed = kind === "xai" ? grokEfforts(req.modelId) : req.model?.caps.reasoning?.efforts ?? null;
    if (off) {
      if (allowed?.includes("none") || (kind !== "xai" && !allowed)) reasoning.effort = "none";
      else if (allowed?.includes("minimal")) reasoning.effort = "minimal";
      else if (req.model?.caps.reasoning && !req.model.caps.reasoning.canDisable) pushDrop(req, "reasoning.enabled", "This model always reasons");
    } else if (r.effort) {
      if (kind === "xai" && !allowed) pushDrop(req, "reasoning.effort", "This Grok model doesn't take a reasoning effort");
      else reasoning.effort = clampEffort(r.effort, allowed?.filter((e) => e !== "none"));
    } else if (r.enabled === true && allowed?.includes("medium")) reasoning.effort = "medium";
  }
  if (reasoningModel && kind !== "xai" && !(r?.exclude)) reasoning.summary = "auto";
  if (Object.keys(reasoning).length) body.reasoning = reasoning;
  if (reasoningModel) include.add("reasoning.encrypted_content");

  // text: verbosity + structured output
  const text: Json = {};
  if (p.verbosity) text.verbosity = p.verbosity;
  const rf = p.responseFormat;
  if (rf?.type === "json_object") text.format = { type: "json_object" };
  else if (rf?.type === "json_schema") {
    const f: Json = { type: "json_schema", name: rf.name || "response", schema: rf.strict ? sanitizeSchema(rf.schema, "strict") : rf.schema };
    f.strict = rf.strict === true;
    text.format = f;
  }
  if (Object.keys(text).length) body.text = text;

  // tools
  const tools: Json[] = req.tools.map((t) => {
    const strict = t.strict === true;
    const tool: Json = { type: "function", name: t.name, parameters: sanitizeSchema(t.parameters, strict ? "strict" : "openai"), strict };
    if (t.description) tool.description = t.description;
    return tool;
  });
  if (p.webSearch?.enabled) {
    const ws: Json = { type: "web_search" };
    if (p.webSearch.contextSize && kind === "openai") ws.search_context_size = p.webSearch.contextSize;
    tools.push(ws);
  }
  if (tools.length) {
    body.tools = tools;
    const tc = p.toolChoice;
    if (tc !== undefined && req.tools.length) body.tool_choice = typeof tc === "string" ? tc : { type: "function", name: tc.name };
    if (p.parallelToolCalls !== undefined && req.tools.length) body.parallel_tool_calls = p.parallelToolCalls;
  }

  if (p.logprobs && kind === "openai") {
    include.add("message.output_text.logprobs");
    if (p.topLogprobs !== undefined) body.top_logprobs = p.topLogprobs;
  }
  if (p.serviceTier) body.service_tier = p.serviceTier;
  if (p.user !== undefined && p.user !== "") body[kind === "openai" ? "safety_identifier" : "user"] = p.user;
  if (kind === "openai" && p.promptCache !== false && req.convId) body.prompt_cache_key = req.convId.slice(0, 64);
  if (include.size) body.include = [...include];

  deepMerge(body, bodyPassthrough(req.passthrough));
  deepMerge(body, req.extraBody);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: req.stream ? "text/event-stream" : "application/json",
    ...(ctx.def.staticHeaders ?? {}),
    ...(ctx.cfg.headers ?? {}),
  };
  const extra = req.passthrough.$headers;
  if (isPlainObject(extra)) for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== "") headers[k] = String(v);

  return {
    url: joinUrl(ctx.baseUrl, ctx.def.paths["openai-responses"] ?? "/responses"),
    method: "POST",
    headers,
    body: JSON.stringify(body),
    framing: "sse",
    auth: { providerId: ctx.cfg.id, style: ctx.def.auth },
    debugBody: redactForDebug(body),
  };
}

/* ───────────────────────── stream normalisation */

function usageMeta(u: unknown): Partial<MessageStats> {
  const r = asRecord(u);
  if (!r) return {};
  const m: Partial<MessageStats> = {};
  const inp = asNumber(r.input_tokens);
  const out = asNumber(r.output_tokens);
  const cached = asNumber(asRecord(r.input_tokens_details)?.cached_tokens);
  const reasoning = asNumber(asRecord(r.output_tokens_details)?.reasoning_tokens);
  if (inp !== undefined) m.promptTokens = inp;
  if (out !== undefined) m.completionTokens = out;
  if (cached !== undefined) m.cachedTokens = cached;
  if (reasoning !== undefined) m.reasoningTokens = reasoning;
  if (typeof r.cost === "number") m.cost = r.cost;
  return m;
}

function annotationOf(a: unknown): Annotation | null {
  const r = asRecord(a);
  if (!r) return null;
  if (r.type === "url_citation") {
    const url = asString(r.url);
    if (!url) return null;
    const uc: NonNullable<Annotation["url_citation"]> = { url };
    const title = asString(r.title);
    if (title) uc.title = title;
    const s = asNumber(r.start_index);
    const e = asNumber(r.end_index);
    if (s !== undefined) uc.start_index = s;
    if (e !== undefined) uc.end_index = e;
    return { type: "url_citation", url_citation: uc };
  }
  return { ...r, type: asString(r.type) ?? "annotation" };
}

function logprobsOf(v: unknown): TokenLogprob[] | undefined {
  const list = asArray(v)
    .map((x) => asRecord(x))
    .filter((x): x is Json => !!x && typeof x.token === "string" && typeof x.logprob === "number")
    .map((x) => {
      const lp: TokenLogprob = { token: x.token as string, logprob: x.logprob as number };
      const top = asArray(x.top_logprobs)
        .map((t) => asRecord(t))
        .filter((t): t is Json => !!t && typeof t.token === "string" && typeof t.logprob === "number")
        .map((t) => ({ token: t.token as string, logprob: t.logprob as number }));
      if (top.length) lp.top_logprobs = top;
      return lp;
    });
  return list.length ? list : undefined;
}

interface CallState {
  call: ToolCall;
  emitted: number;
}

export class ResponsesParser implements StreamParser {
  private calls = new Map<number, CallState>();
  private order: number[] = [];
  private lastSummary: string | null = null;
  private sawReasoning = false;
  private textSeen = new Set<string>();
  private finished = false;
  private readonly format: ReasoningFormat;
  private readonly salt = Math.random().toString(36).slice(2, 8);

  constructor(kind: ProviderKind) {
    this.format = formatFor(kind);
  }

  push(ev: { event?: string; data: string }): ParserOut[] {
    const data = ev.data.trim();
    if (!data || data === "[DONE]") return [];
    let j: Json | undefined;
    try {
      j = asRecord(JSON.parse(data));
    } catch {
      return [];
    }
    if (!j) return [];
    return this.handle(j, asString(j.type) ?? ev.event ?? "");
  }

  private snapshot(): ToolCall[] {
    return this.order.map((i, n) => {
      const c = this.calls.get(i)!.call;
      return { id: c.id || `call_${this.salt}_${n}`, type: "function" as const, function: { ...c.function } };
    });
  }

  private callAt(index: number, item?: Json): CallState {
    let st = this.calls.get(index);
    if (!st) {
      st = { call: { id: asString(item?.call_id) ?? "", type: "function", function: { name: asString(item?.name) ?? "", arguments: asString(item?.arguments) ?? "" } }, emitted: 0 };
      this.calls.set(index, st);
      this.order.push(index);
    }
    return st;
  }

  private reasoningText(key: string, text: string): ParserOut[] {
    if (!text) return [];
    let prefix = "";
    if (this.lastSummary !== null && this.lastSummary !== key && this.sawReasoning) prefix = "\n\n";
    this.lastSummary = key;
    this.sawReasoning = true;
    return [{ delta: { reasoning: prefix + text } }];
  }

  private reasoningDone(item: Json): ParserOut[] {
    const data = asString(item.encrypted_content);
    if (!data) return [];
    const d: ReasoningDetail = { type: "reasoning.encrypted", data, format: this.format };
    const id = asString(item.id);
    if (id) d.id = id;
    return [{ delta: { reasoningDetails: [d] } }];
  }

  private completed(resp: Json, incomplete: boolean): ParserOut[] {
    this.finished = true;
    const meta: Partial<MessageStats> = usageMeta(resp.usage);
    const model = asString(resp.model);
    if (model) meta.model = model;
    const id = asString(resp.id);
    if (id) meta.generationId = id;
    if (incomplete) {
      const reason = asString(asRecord(resp.incomplete_details)?.reason) ?? "incomplete";
      meta.nativeFinishReason = reason;
      meta.finishReason = reason === "content_filter" ? "content_filter" : "length";
    } else {
      meta.nativeFinishReason = asString(resp.status) ?? "completed";
      meta.finishReason = this.order.length ? "tool_calls" : "stop";
    }
    return [{ meta }];
  }

  handle(j: Json, type: string): ParserOut[] {
    switch (type) {
      case "response.created":
      case "response.in_progress": {
        const resp = asRecord(j.response) ?? {};
        const meta: Partial<MessageStats> = {};
        const id = asString(resp.id);
        if (id) meta.generationId = id;
        const model = asString(resp.model);
        if (model) meta.model = model;
        return Object.keys(meta).length ? [{ meta }] : [];
      }
      case "response.output_item.added": {
        const item = asRecord(j.item) ?? {};
        const idx = asNumber(j.output_index) ?? this.calls.size;
        if (item.type === "function_call") {
          this.callAt(idx, item);
          return [{ delta: { toolCalls: this.snapshot() } }];
        }
        if (item.type === "web_search_call") return [{ status: "Searching the web…" }];
        return [];
      }
      case "response.function_call_arguments.delta": {
        const st = this.callAt(asNumber(j.output_index) ?? 0);
        st.call.function.arguments += asString(j.delta) ?? "";
        if (st.call.function.arguments.length - st.emitted < TOOL_SNAPSHOT_STEP) return [];
        st.emitted = st.call.function.arguments.length;
        return [{ delta: { toolCalls: this.snapshot() } }];
      }
      case "response.function_call_arguments.done": {
        const st = this.callAt(asNumber(j.output_index) ?? 0);
        const args = asString(j.arguments);
        if (args !== undefined) st.call.function.arguments = args;
        st.emitted = st.call.function.arguments.length;
        return [{ delta: { toolCalls: this.snapshot() } }];
      }
      case "response.output_text.delta": {
        const text = asString(j.delta) ?? "";
        const delta: StreamDelta = {};
        if (text) {
          delta.content = text;
          this.textSeen.add(`${j.output_index}:${j.content_index}`);
        }
        const lp = logprobsOf(j.logprobs);
        if (lp) delta.logprobs = lp;
        return Object.keys(delta).length ? [{ delta }] : [];
      }
      case "response.refusal.delta": {
        const text = asString(j.delta) ?? "";
        return text ? [{ delta: { content: text } }] : [];
      }
      case "response.reasoning_summary_text.delta":
        return this.reasoningText(`s:${j.output_index}:${j.summary_index}`, asString(j.delta) ?? "");
      case "response.reasoning_text.delta":
        return this.reasoningText(`t:${j.output_index}:${j.content_index}`, asString(j.delta) ?? "");
      case "response.output_text.annotation.added": {
        const a = annotationOf(j.annotation);
        return a ? [{ delta: { annotations: [a] } }] : [];
      }
      case "response.output_item.done": {
        const item = asRecord(j.item) ?? {};
        if (item.type === "reasoning") return this.reasoningDone(item);
        if (item.type === "function_call") {
          const st = this.callAt(asNumber(j.output_index) ?? 0, item);
          const args = asString(item.arguments);
          if (args !== undefined) st.call.function.arguments = args;
          const callId = asString(item.call_id);
          if (callId) st.call.id = callId;
          const name = asString(item.name);
          if (name) st.call.function.name = name;
          return [{ delta: { toolCalls: this.snapshot() } }];
        }
        return [];
      }
      case "response.web_search_call.in_progress":
      case "response.web_search_call.searching":
        return [{ status: "Searching the web…" }];
      case "response.completed":
        return this.completed(asRecord(j.response) ?? {}, false);
      case "response.incomplete":
        return this.completed(asRecord(j.response) ?? {}, true);
      case "response.failed": {
        const resp = asRecord(j.response) ?? {};
        throw errorFromObject(resp.error ? { error: resp.error } : resp, null);
      }
      case "error":
        throw errorFromObject(j.error ? j : { error: j }, null);
      default:
        return [];
    }
  }

  end(): ParserOut[] {
    if (!this.finished) throw new ProviderError("The response ended before the model finished (connection dropped).", null, "network", true, null);
    return [];
  }

  /** Non-streaming: a whole Response object → outputs. */
  whole(resp: Json): ParserOut[] {
    if (resp.error && asRecord(resp.error)) throw errorFromObject({ error: resp.error }, null);
    const out: ParserOut[] = [];
    let summaryIdx = 0;
    asArray(resp.output).forEach((raw, i) => {
      const item = asRecord(raw);
      if (!item) return;
      if (item.type === "reasoning") {
        for (const s of asArray(item.summary)) out.push(...this.reasoningText(`s:${i}:${summaryIdx++}`, asString(asRecord(s)?.text) ?? ""));
        for (const c of asArray(item.content)) out.push(...this.reasoningText(`t:${i}`, asString(asRecord(c)?.text) ?? ""));
        out.push(...this.reasoningDone(item));
      } else if (item.type === "message") {
        for (const c of asArray(item.content)) {
          const cr = asRecord(c);
          if (!cr) continue;
          const text = asString(cr.text) ?? asString(cr.refusal) ?? "";
          const delta: StreamDelta = {};
          if (text) delta.content = text;
          const anns = asArray(cr.annotations).map(annotationOf).filter((a): a is Annotation => !!a);
          if (anns.length) delta.annotations = anns;
          const lp = logprobsOf(cr.logprobs);
          if (lp) delta.logprobs = lp;
          if (Object.keys(delta).length) out.push({ delta });
        }
      } else if (item.type === "function_call") {
        this.callAt(i, item);
      }
    });
    if (this.order.length) out.push({ delta: { toolCalls: this.snapshot() } });
    out.push(...this.completed(resp, resp.status === "incomplete"));
    return out;
  }
}

function createParser(req: ChatRequest): ResponsesParser {
  return new ResponsesParser(kindOf(req));
}

/** Provider kind for a request (the parser has no context): the configured instance, else guessed from the id. */
function kindOf(req: ChatRequest): ProviderKind {
  const kind = resolveProvider(req.providerId)?.def.kind;
  if (kind) return kind;
  const id = req.providerId.toLowerCase();
  if (id === "xai" || id.startsWith("xai")) return "xai";
  if (id.startsWith("lmstudio")) return "lmstudio";
  if (id.startsWith("openrouter")) return "openrouter";
  return req.ref.startsWith("xai:") ? "xai" : "openai";
}

function parseResponse(json: unknown, req: ChatRequest): ParserOut[] {
  const r = asRecord(json);
  if (!r) return [];
  return createParser(req).whole(r);
}

export const responsesAdapter: DialectAdapter = {
  dialect: "openai-responses",
  buildRequest,
  createParser,
  parseResponse,
  parseError: (status, body, headers) => errorFromHttp(status, body, headers),
};

export { buildRequest as buildResponsesRequest };
