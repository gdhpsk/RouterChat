// Anthropic Messages API dialect (Anthropic direct, Anthropic-compatible servers, and the /messages endpoints of
// DeepSeek, Ollama and LM Studio). providers.md §5 (mapping, history conversion, stream normalisation, errors).
//
// Highlights:
// - thinking per Claude generation (adaptive + output_config.effort vs legacy budget_tokens, always-on models,
//   `between_tools` / `disabled` off switches), with a self-healing override cache: a 400 that names a feature the
//   model rejects records a fix for that model and is reported as retryable once, so the next build adapts;
// - thinking blocks round-trip unmodified (signatures, redacted thinking), in their original order, via an ordered
//   "layout" detail stored next to the thinking details; foreign signatures (other providers) are never sent;
// - preserved thinking: requests to Anthropic opt into `block_binding.prefix_mismatch_behavior: "drop_block"` so a
//   history edit (regenerate, compaction, tool toggles) degrades instead of failing;
// - tool_result merging into one user message (images inside tool results), PDFs as document blocks;
// - automatic prompt caching (≤ 4 breakpoints: last tool, system, last two user turns);
// - server web search tool, citations → annotations, `pause_turn` continuation (`parser.continuation()`).
import type { Annotation, Attachment, ChatMessage, MessageStats, ModelInfo, ProviderKind, ReasoningDetail, ToolCall } from "../../core/types";
import { deepMerge, isPlainObject } from "../../params/state";
import { errorFromHttp, errorFromObject } from "../errors";
import { clampEffort, filterReasoningDetails } from "../reasoning";
import { sanitizeSchema } from "../toolschema";
import { ProviderError, type ChatRequest, type DialectAdapter, type ParserOut, type ProviderContext, type StreamParser, type WireRequest } from "../types";
import { asArray, asNumber, asRecord, asString, dataUrlBase64, dataUrlMime, joinUrl, redactForDebug } from "../util";

type Json = Record<string, unknown>;

export const ANTHROPIC_FORMAT = "anthropic-claude-v1" as const;
/** id of the reasoning detail that stores the original block order of an assistant message */
export const LAYOUT_ID = "rc:anthropic-layout";
export const BINDING_BETA = "thinking-binding-controls-2026-08-01";
export const MAX_CONTINUATIONS = 5;
const DEFAULT_VERSION = "2023-06-01";
/** tool-call snapshots while input JSON streams are emitted at most every this many characters */
const TOOL_SNAPSHOT_STEP = 2048;

/* ───────────────────────── model profiles */

export interface ClaudeProfile {
  /** a Claude model id (false = a non-Claude model behind an Anthropic-compatible endpoint) */
  claude: boolean;
  family: string;
  /** major * 10 + minor, e.g. 45 for 4.5; 0 when unknown */
  version: number;
  thinking: "adaptive" | "budget" | "none";
  /** omitting `thinking` runs adaptive thinking */
  defaultOn: boolean;
  /** thinking can't be turned off */
  alwaysOn: boolean;
  /** how to turn thinking off */
  off: "omit" | "disabled" | "disabled-le-high" | "between_tools" | "never";
  /** output_config.effort values, null = no effort parameter */
  efforts: string[] | null;
  /** temperature / top_p / top_k accepted */
  sampling: boolean;
  /** tool_choice any / tool accepted */
  forcedTool: boolean;
  maxOutput: number;
  /** web_search_20260209 (dynamic filtering) */
  newWebSearch: boolean;
  /** thinking.display accepted (default "omitted" on these models, so we ask for "summarized") */
  display: boolean;
  /** output_config.format (structured outputs) and strict tools */
  structured: boolean;
  /** fine-grained tool input streaming */
  eager: boolean;
}

const E5 = ["low", "medium", "high", "xhigh", "max"];
const E4 = ["low", "medium", "high", "max"];
const E3 = ["low", "medium", "high"];

function profile(p: Partial<ClaudeProfile> & Pick<ClaudeProfile, "family" | "version">): ClaudeProfile {
  return {
    claude: true,
    thinking: "adaptive",
    defaultOn: false,
    alwaysOn: false,
    off: "omit",
    efforts: E5,
    sampling: false,
    forcedTool: true,
    maxOutput: 128_000,
    newWebSearch: true,
    display: true,
    structured: true,
    eager: true,
    ...p,
  };
}

const LEGACY = (family: string, version: number, maxOutput: number, thinking: "budget" | "none" = "budget"): ClaudeProfile =>
  profile({ family, version, thinking, efforts: null, sampling: true, maxOutput, newWebSearch: false, display: false, structured: false, eager: version >= 40 });

/** Capability profile of a model id (override table from Anthropic's model docs, Dec 2026). */
export function claudeProfile(modelId: string): ClaudeProfile {
  const s = modelId.toLowerCase();
  if (!s.includes("claude")) {
    return { ...LEGACY("other", 0, 8192), claude: false, eager: false };
  }
  let family = "";
  let major = 0;
  let minor = 0;
  let m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d)(?!\d))?/.exec(s);
  if (m) {
    family = m[1];
    major = Number(m[2]);
    minor = m[3] ? Number(m[3]) : 0;
  } else if ((m = /claude-(\d+)(?:[-.](\d)(?!\d))?-(opus|sonnet|haiku)/.exec(s))) {
    family = m[3];
    major = Number(m[1]);
    minor = m[2] ? Number(m[2]) : 0;
  } else {
    // unknown Claude id: assume the newest generation (adaptive); 400s teach the override cache
    return profile({ family: "unknown", version: 0, sampling: true });
  }
  const v = major * 10 + minor;
  switch (family) {
    case "fable":
    case "mythos":
      return profile({ family, version: v, defaultOn: true, alwaysOn: true, off: "never", forcedTool: v < 51 });
    case "opus":
      if (v >= 55) return profile({ family, version: v, defaultOn: true, alwaysOn: true, off: "never", forcedTool: false });
      if (v >= 50) return profile({ family, version: v, defaultOn: true, off: "disabled-le-high" });
      if (v >= 47) return profile({ family, version: v });
      if (v >= 46) return profile({ family, version: v, efforts: E4, sampling: true, display: false });
      if (v >= 45) return { ...LEGACY(family, v, 64_000), efforts: E3, structured: true };
      if (v >= 40) return LEGACY(family, v, 32_000);
      return LEGACY(family, v, 4096, "none");
    case "sonnet":
      if (v >= 55) return profile({ family, version: v, defaultOn: true, off: "between_tools", forcedTool: false });
      if (v >= 50) return profile({ family, version: v, defaultOn: true, off: "disabled" });
      if (v >= 46) return profile({ family, version: v, efforts: E4, sampling: true, display: false });
      if (v >= 37) return LEGACY(family, v, 64_000);
      if (v >= 35) return LEGACY(family, v, 8192, "none");
      return LEGACY(family, v, 4096, "none");
    default: // haiku
      if (v >= 55) return profile({ family, version: v, defaultOn: true, off: "disabled-le-high", newWebSearch: false });
      if (v >= 45) return { ...LEGACY(family, v, 64_000), structured: true };
      if (v >= 35) return LEGACY(family, v, 8192, "none");
      return LEGACY(family, v, 4096, "none");
  }
}

/* ───────────────────────── override cache (retry-once-on-400) */

export type Fix =
  | "legacyThinking" | "adaptiveThinking" | "noBinding" | "noSampling" | "noEffort" | "oldWebSearch" | "noDisable"
  | "noDisplay" | "noForcedTool" | "noEager" | "noStrictTools" | "noOutputFormat";

type Feature =
  | "adaptive" | "budget" | "binding" | "sampling" | "effort" | "webNew" | "disabled" | "display" | "forcedTool" | "eager"
  | "strict" | "outputFormat" | "thinkingBlocks" | "maxTokens";

interface Sent {
  key: string;
  modelId: string;
  convId?: string;
  features: Set<Feature>;
  at: number;
}

const fixes = new Map<string, Set<Fix>>();
const maxOutputOverride = new Map<string, number>();
const stripThinkingConvs = new Set<string>();
const recent: Sent[] = [];
const RECENT_MAX = 32;
const RECENT_TTL_MS = 15 * 60_000;

function keyOf(providerId: string, modelId: string): string {
  return `${providerId}|${modelId}`;
}

function fixesFor(key: string): Set<Fix> {
  return fixes.get(key) ?? new Set();
}

function remember(sent: Sent): void {
  recent.push(sent);
  if (recent.length > RECENT_MAX) recent.splice(0, recent.length - RECENT_MAX);
}

/** Test hook: forget learned overrides. */
export function resetAnthropicOverrides(): void {
  fixes.clear();
  maxOutputOverride.clear();
  stripThinkingConvs.clear();
  recent.length = 0;
}

/** Learned overrides for a model (diagnostics / tests). */
export function anthropicOverrides(providerId: string, modelId: string): Fix[] {
  return [...fixesFor(keyOf(providerId, modelId))];
}

function candidate(feature: Feature, modelHint?: string): Sent | undefined {
  const now = Date.now();
  for (let i = recent.length - 1; i >= 0; i--) {
    const s = recent[i];
    if (now - s.at > RECENT_TTL_MS) break;
    if (!s.features.has(feature)) continue;
    if (modelHint && !s.modelId.toLowerCase().startsWith(modelHint.toLowerCase())) continue;
    return s;
  }
  return undefined;
}

function addFix(feature: Feature, fix: Fix, modelHint?: string): boolean {
  const s = candidate(feature, modelHint);
  if (!s) return false;
  const set = fixes.get(s.key) ?? new Set<Fix>();
  if (set.has(fix)) return false;
  set.add(fix);
  if (fix === "legacyThinking") set.delete("adaptiveThinking");
  if (fix === "adaptiveThinking") set.delete("legacyThinking");
  fixes.set(s.key, set);
  return true;
}

/**
 * Learns from a 400: when the message names a request feature this model rejects, records the fix for the model
 * that most recently sent that feature and returns true (the first time only).
 */
export function learnFromError(message: string): boolean {
  const msg = message.toLowerCase();
  const modelHint = /\b(claude-[a-z0-9.-]+)/.exec(msg)?.[1];
  if (/invalid `?signature`?|bound to a different conversation|thinking block.*(invalid|signature)/.test(msg)) {
    const s = candidate("thinkingBlocks");
    if (s?.convId && !stripThinkingConvs.has(s.convId)) {
      stripThinkingConvs.add(s.convId);
      return true;
    }
    return false;
  }
  if (/block_binding|thinking-binding-controls|prefix_mismatch_behavior/.test(msg) && /not permitted|unknown|unexpected|invalid|unsupported|not supported/.test(msg)) {
    return addFix("binding", "noBinding", modelHint);
  }
  const tooMany = /max_tokens:?\s*(\d+)\s*>\s*(\d+)/.exec(msg);
  if (tooMany) {
    const s = candidate("maxTokens", modelHint);
    const limit = Number(tooMany[2]);
    if (s && limit > 0 && maxOutputOverride.get(s.key) !== limit) {
      maxOutputOverride.set(s.key, limit);
      return true;
    }
    return false;
  }
  if (/thinking/.test(msg) && /adaptive/.test(msg) && !/budget_tokens/.test(msg)) return addFix("adaptive", "legacyThinking", modelHint);
  if (/budget_tokens|thinking\.type.{0,40}enabled|type.{0,12}"?enabled"?.{0,40}(not supported|deprecated|removed)/.test(msg)) return addFix("budget", "adaptiveThinking", modelHint);
  if (/thinking/.test(msg) && /disabled|between_tools/.test(msg)) return addFix("disabled", "noDisable", modelHint);
  if (/thinking\.display|display/.test(msg) && /thinking/.test(msg)) return addFix("display", "noDisplay", modelHint);
  if (/web_search_2026/.test(msg)) return addFix("webNew", "oldWebSearch", modelHint);
  if (/eager_input_streaming/.test(msg)) return addFix("eager", "noEager", modelHint);
  if (/tool_choice/.test(msg) && /\b(any|tool)\b/.test(msg)) return addFix("forcedTool", "noForcedTool", modelHint);
  if (/\beffort\b/.test(msg)) return addFix("effort", "noEffort", modelHint);
  if (/\b(temperature|top_p|top_k)\b/.test(msg)) return addFix("sampling", "noSampling", modelHint);
  if (/output_config|output_format|json_schema/.test(msg)) return addFix("outputFormat", "noOutputFormat", modelHint);
  if (/\bstrict\b/.test(msg)) return addFix("strict", "noStrictTools", modelHint);
  return false;
}

function parseError(status: number, body: string, headers: Record<string, string>): ProviderError {
  const err = errorFromHttp(status, body, headers);
  if (status === 400 && (err.code === "invalid_request" || err.code === "context_length" || err.code === "unknown")) {
    if (err.code !== "context_length" || /max_tokens:?\s*\d+\s*>/.test(err.message)) {
      if (learnFromError(err.message)) {
        // the next build uses the learned override: retry once, immediately
        err.retryable = true;
        err.retryAfterMs = 0;
        if (err.code === "context_length") err.code = "invalid_request";
      }
    }
  }
  return err;
}

/* ───────────────────────── small helpers */

function pushDrop(req: ChatRequest, key: string, reason: string): void {
  if (!req.dropped.some((d) => d.key === key)) req.dropped.push({ key, reason });
}

function bodyPassthrough(pt: Record<string, unknown>): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(pt)) if (!k.startsWith("$")) out[k] = v;
  return out;
}

function metaOf(req: ChatRequest): Json {
  return asRecord(req.passthrough.$meta) ?? {};
}

const IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

function imageBlock(url: string, mimeHint?: string): Json | null {
  if (url.startsWith("data:")) {
    let mime = dataUrlMime(url) || mimeHint || "";
    if (mime === "image/jpg") mime = "image/jpeg";
    if (!IMAGE_MIMES.has(mime)) return null;
    return { type: "image", source: { type: "base64", media_type: mime, data: dataUrlBase64(url) } };
  }
  if (/^https?:\/\//i.test(url)) return { type: "image", source: { type: "url", url } };
  return null;
}

function textFile(a: Attachment, text: string): string {
  return `\n\n<file name="${a.name}">\n${text}\n</file>`;
}

const SYSTEMISH = (kind: ProviderKind) => kind === "anthropic" || kind === "anthropic-compatible";

/** Adds additionalProperties:false to object schemas that don't say otherwise (structured-output requirement). */
function closeObjects(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(closeObjects);
  if (!isPlainObject(node)) return node;
  const out: Json = {};
  for (const [k, v] of Object.entries(node)) out[k] = k === "properties" && isPlainObject(v) ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, closeObjects(pv)])) : closeObjects(v);
  if (out.type === "object" && out.additionalProperties === undefined) out.additionalProperties = false;
  return out;
}

/* ───────────────────────── layout (original block order of an assistant message) */

export type LayoutItem =
  | { k: "th" }
  | { k: "tx"; n: number; c?: unknown[] }
  | { k: "tu"; id: string }
  | { k: "raw"; b: Json };

function layoutDetail(items: LayoutItem[]): ReasoningDetail {
  return { type: "reasoning.encrypted", data: JSON.stringify({ v: 1, items }), format: ANTHROPIC_FORMAT, id: LAYOUT_ID };
}

function readLayouts(details: readonly ReasoningDetail[]): LayoutItem[] | null {
  let items: LayoutItem[] | null = null;
  for (const d of details) {
    if (d.type !== "reasoning.encrypted" || d.id !== LAYOUT_ID) continue;
    try {
      const parsed = JSON.parse(d.data) as { items?: unknown };
      if (!Array.isArray(parsed.items)) return null;
      items = [...(items ?? []), ...(parsed.items as LayoutItem[])];
    } catch {
      return null;
    }
  }
  return items;
}

function isThinkingDetail(d: ReasoningDetail): boolean {
  if (d.format !== ANTHROPIC_FORMAT) return false;
  if (d.type === "reasoning.text") return true;
  return d.type === "reasoning.encrypted" && d.id !== LAYOUT_ID;
}

function thinkingBlock(d: ReasoningDetail): Json | null {
  if (d.type === "reasoning.text") return typeof d.signature === "string" && d.signature ? { type: "thinking", thinking: d.text, signature: d.signature } : null;
  if (d.type === "reasoning.encrypted") return d.data ? { type: "redacted_thinking", data: d.data } : null;
  return null;
}

function toolUseBlock(tc: ToolCall): Json {
  let input: unknown = {};
  const args = tc.function.arguments?.trim();
  if (args) {
    try {
      input = JSON.parse(args);
    } catch {
      input = { _raw: args };
    }
  }
  if (!isPlainObject(input)) input = { value: input };
  return { type: "tool_use", id: tc.id, name: tc.function.name, input };
}

/** Assistant message → content blocks (thinking first and unmodified, original order when a layout is stored). */
export function assistantBlocks(m: ChatMessage, opts: { providerId: string; keepThinking: boolean; keepServer: boolean }): Json[] {
  const details = opts.keepThinking ? filterReasoningDetails(m, opts.providerId) : [];
  const thinking = details.filter(isThinkingDetail);
  const calls = m.toolCalls ?? [];
  const content = m.content ?? "";
  const layout = details.length ? readLayouts(m.reasoningDetails ?? []) : null;
  if (layout) {
    const textTotal = layout.reduce((n, it) => n + (it.k === "tx" ? it.n : 0), 0);
    const thCount = layout.filter((it) => it.k === "th").length;
    const tuIds = layout.filter((it): it is { k: "tu"; id: string } => it.k === "tu").map((it) => it.id);
    const callIds = calls.map((c) => c.id);
    const valid = textTotal === content.length && thCount === thinking.length && tuIds.length === callIds.length && tuIds.every((id) => callIds.includes(id));
    if (valid) {
      const out: Json[] = [];
      let pos = 0;
      let th = 0;
      for (const it of layout) {
        if (it.k === "th") {
          const b = thinkingBlock(thinking[th++]);
          if (b) out.push(b);
        } else if (it.k === "tx") {
          const text = content.slice(pos, pos + it.n);
          pos += it.n;
          if (!text.trim()) continue;
          const block: Json = { type: "text", text };
          if (opts.keepServer && Array.isArray(it.c) && it.c.length) block.citations = it.c;
          out.push(block);
        } else if (it.k === "tu") {
          const tc = calls.find((c) => c.id === it.id);
          if (tc) out.push(toolUseBlock(tc));
        } else if (it.k === "raw" && opts.keepServer && isPlainObject(it.b)) {
          out.push(it.b);
        }
      }
      return out;
    }
  }
  const out: Json[] = [];
  for (const d of thinking) {
    const b = thinkingBlock(d);
    if (b) out.push(b);
  }
  if (content.trim()) out.push({ type: "text", text: content });
  for (const tc of calls) out.push(toolUseBlock(tc));
  return out;
}

/* ───────────────────────── history → wire */

interface WireMsg {
  role: "user" | "assistant";
  content: Json[];
}

function toolResultText(m: ChatMessage): string {
  const c = m.content ?? "";
  if (m.toolStatus === "error" && c && !/^error/i.test(c)) return `Error: ${c}`;
  if ((m.toolStatus === "denied" || m.toolStatus === "cancelled") && !c.trim()) return `The tool call was ${m.toolStatus}.`;
  return c;
}

function userBlocks(m: ChatMessage, kind: ProviderKind, claude: boolean, model: ModelInfo | undefined): Json[] {
  let text = m.content ?? "";
  const media: Json[] = [];
  const notes: string[] = [];
  const nativePdf = claude && SYSTEMISH(kind) ? true : model && model.caps.source !== "default" ? model.caps.input.includes("pdf") : false;
  for (const a of m.attachments ?? []) {
    if (a.kind === "text") {
      text += textFile(a, a.text ?? "");
      continue;
    }
    const url = a.dataUrl ?? "";
    if (a.kind === "image") {
      const b = url ? imageBlock(url, a.mime) : null;
      if (b) media.push(b);
      else notes.push(url ? `[Image "${a.name}" not sent: unsupported format ${a.mime}]` : `[Image "${a.name}" could not be loaded]`);
    } else if (a.kind === "pdf") {
      if (nativePdf && url.startsWith("data:")) media.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: dataUrlBase64(url) }, title: a.name });
      else if (a.text) text += textFile(a, a.text);
      else notes.push(`[PDF "${a.name}" not sent: this provider can't read PDFs]`);
    } else if (a.kind === "audio") {
      notes.push(`[Audio "${a.name}" not sent: Claude can't take audio]`);
    }
  }
  if (notes.length) text += `${text ? "\n\n" : ""}${notes.join("\n")}`;
  const out = [...media];
  if (text.trim()) out.push({ type: "text", text });
  if (!out.length) out.push({ type: "text", text: "(empty message)" });
  return out;
}

function toolResultBlock(m: ChatMessage): Json {
  const text = toolResultText(m);
  const images: Json[] = [];
  for (const url of m.toolImages ?? []) {
    const b = imageBlock(url);
    if (b) images.push(b);
  }
  const block: Json = { type: "tool_result", tool_use_id: m.toolCallId ?? "" };
  if (images.length) block.content = [{ type: "text", text: text || "(no text output)" }, ...images];
  else block.content = text || "(no output)";
  if (m.toolStatus === "error" || m.toolStatus === "denied" || m.toolStatus === "cancelled") block.is_error = true;
  return block;
}

export interface ConvertOptions {
  kind: ProviderKind;
  claude: boolean;
  keepThinking: boolean;
  keepServer: boolean;
}

/** Canonical history → Anthropic messages (+ extra system text from role:"system" rows). */
export function toAnthropicMessages(req: ChatRequest, o: ConvertOptions): { messages: WireMsg[]; systemExtra: string[]; hasToolBlocks: boolean } {
  const out: WireMsg[] = [];
  const systemExtra: string[] = [];
  let hasToolBlocks = false;
  const push = (role: WireMsg["role"], content: Json[]) => {
    if (!content.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...content);
    else out.push({ role, content: [...content] });
  };
  let pending: string[] = [];
  let results: Json[] = [];
  const answered = new Set<string>();
  const flush = () => {
    if (!pending.length) return;
    for (const id of pending) {
      if (!answered.has(id)) results.push({ type: "tool_result", tool_use_id: id, content: "No result: this tool call was cancelled or not answered.", is_error: true });
    }
    push("user", results);
    results = [];
    pending = [];
    answered.clear();
  };
  for (const m of req.messages) {
    if (m.role === "tool") {
      const id = m.toolCallId ?? "";
      if (pending.includes(id) && !answered.has(id)) {
        results.push(toolResultBlock(m));
        answered.add(id);
      }
      continue;
    }
    if (m.role === "assistant") {
      flush();
      const blocks = assistantBlocks(m, { providerId: req.providerId, keepThinking: o.keepThinking, keepServer: o.keepServer });
      if (!blocks.length) continue;
      push("assistant", blocks);
      pending = blocks.filter((b) => b.type === "tool_use").map((b) => String(b.id));
      if (pending.length) hasToolBlocks = true;
      continue;
    }
    if (m.role === "user") {
      flush();
      push("user", userBlocks(m, o.kind, o.claude, req.model));
      continue;
    }
    if (m.content?.trim()) systemExtra.push(m.content);
  }
  flush();
  if (out.length && out[0].role !== "user") out.unshift({ role: "user", content: [{ type: "text", text: "(conversation continues)" }] });
  if (!out.length) out.push({ role: "user", content: [{ type: "text", text: "(empty message)" }] });
  // a trailing assistant turn is a prefill / pause_turn continuation: no trailing whitespace allowed
  const last = out[out.length - 1];
  if (last.role === "assistant") {
    const lb = last.content[last.content.length - 1];
    if (lb?.type === "text" && typeof lb.text === "string") {
      const t = lb.text.replace(/\s+$/, "");
      if (t) lb.text = t;
      else last.content.pop();
      if (!last.content.length) out.pop();
    }
  }
  return { messages: out, systemExtra, hasToolBlocks };
}

/** cache_control on the last block of the last two user turns (tool results included). Returns how many were set. */
function markUserBreakpoints(messages: WireMsg[], max: number): number {
  let n = 0;
  for (let i = messages.length - 1; i >= 0 && n < max; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    const b = m.content[m.content.length - 1];
    if (!b) continue;
    m.content[m.content.length - 1] = { ...b, cache_control: { type: "ephemeral" } };
    n++;
  }
  return n;
}

/* ───────────────────────── thinking plan */

interface ThinkingPlan {
  thinking?: Json;
  effort?: string;
  on: boolean;
  mode: "adaptive" | "budget" | "none";
  budget?: number;
  binding: boolean;
}

const EFFORT_BUDGET: Record<string, number> = { minimal: 1024, low: 2048, medium: 8192, high: 16_384, xhigh: 24_576, max: 32_000 };

function budgetToEffort(b: number): string {
  if (b <= 4096) return "low";
  if (b <= 12_000) return "medium";
  if (b <= 24_000) return "high";
  return "max";
}

function planThinking(req: ChatRequest, prof: ClaudeProfile, fx: Set<Fix>, kind: ProviderKind): ThinkingPlan {
  const r = req.params.reasoning;
  const wantOff = !!r && (r.enabled === false || r.effort === "none");
  const wantOn = !!r && !wantOff && (r.enabled === true || !!r.effort || r.budgetTokens !== undefined);
  const mode: ThinkingPlan["mode"] = fx.has("legacyThinking") ? "budget" : fx.has("adaptiveThinking") ? "adaptive" : prof.thinking;
  const plan: ThinkingPlan = { on: false, mode, binding: false };
  if (mode === "none") {
    if (wantOn) pushDrop(req, "reasoning.enabled", "This model doesn't think");
    return plan;
  }
  if (mode === "budget") {
    if (!wantOn) return plan;
    const budget = Math.max(1024, Math.round(r?.budgetTokens ?? EFFORT_BUDGET[r?.effort ?? ""] ?? 8192));
    plan.on = true;
    plan.budget = budget;
    plan.thinking = { type: "enabled", budget_tokens: budget };
    if (prof.efforts && r?.effort && !fx.has("noEffort")) plan.effort = clampEffort(r.effort, prof.efforts);
    return plan;
  }
  // adaptive
  const effortOf = (): string | undefined => {
    if (!prof.efforts || fx.has("noEffort")) return undefined;
    if (r?.effort && r.effort !== "none") return clampEffort(r.effort, prof.efforts);
    if (r?.budgetTokens !== undefined) return clampEffort(budgetToEffort(r.budgetTokens), prof.efforts);
    return undefined;
  };
  if (wantOff) {
    const off = fx.has("noDisable") && prof.off !== "omit" ? (prof.alwaysOn || prof.defaultOn ? "never" : "omit") : prof.off;
    switch (off) {
      case "omit":
        return plan;
      case "disabled":
      case "disabled-le-high":
        plan.thinking = { type: "disabled" };
        return plan;
      case "between_tools":
        plan.thinking = { type: "between_tools" };
        return plan;
      case "never":
        pushDrop(req, "reasoning.enabled", "This model always thinks; low effort is used instead");
        plan.on = true;
        if (prof.efforts && !fx.has("noEffort")) plan.effort = "low";
        break;
    }
  } else {
    plan.on = wantOn || prof.defaultOn || prof.alwaysOn;
    if (!plan.on) return plan;
    plan.effort = effortOf();
  }
  const thinking: Json = { type: "adaptive" };
  if (!fx.has("noDisplay") && (prof.display || r?.display)) thinking.display = r?.display ?? (r?.exclude ? "omitted" : "summarized");
  if (kind === "anthropic" && prof.claude && !fx.has("noBinding")) {
    thinking.block_binding = { prefix_mismatch_behavior: "drop_block" };
    plan.binding = true;
  }
  plan.thinking = thinking;
  return plan;
}

/* ───────────────────────── request */

function headerValue(h: Record<string, string> | undefined, name: string): string | undefined {
  if (!h) return undefined;
  const k = Object.keys(h).find((x) => x.toLowerCase() === name);
  return k ? h[k] : undefined;
}

function serviceTier(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const s = v.toLowerCase();
  if (s === "standard_only" || s === "standard" || s === "default") return "standard_only";
  if (s === "auto" || s === "priority") return "auto";
  return undefined;
}

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const kind = ctx.def.kind;
  const prof = claudeProfile(req.modelId);
  const key = keyOf(req.providerId, req.modelId);
  const fx = fixesFor(key);
  const p = req.params;
  const features = new Set<Feature>(["maxTokens"]);
  const keepThinking = !(req.convId && stripThinkingConvs.has(req.convId));
  const webOn = !!p.webSearch?.enabled && SYSTEMISH(kind);
  if (p.webSearch?.enabled && !webOn) pushDrop(req, "web", "Web search isn't available on this provider's Anthropic endpoint");

  const conv = toAnthropicMessages(req, { kind, claude: prof.claude, keepThinking, keepServer: webOn });
  if (conv.messages.some((m) => m.role === "assistant" && m.content.some((b) => b.type === "thinking" || b.type === "redacted_thinking"))) features.add("thinkingBlocks");

  // thinking + max_tokens
  const plan = planThinking(req, prof, fx, kind);
  const cap = maxOutputOverride.get(key) ?? (req.model?.caps.maxOutput && req.model.caps.source !== "default" ? req.model.caps.maxOutput : undefined) ?? req.model?.top_provider?.max_completion_tokens ?? prof.maxOutput;
  let maxTokens = p.maxTokens !== undefined ? Math.max(1, Math.round(p.maxTokens)) : Math.min(cap, 32_000);
  if (maxTokens > cap) maxTokens = cap;
  if (plan.mode === "budget" && plan.on && plan.budget !== undefined) {
    // legacy thinking: budget_tokens must be < max_tokens; a final assistant turn in a tool loop must start with thinking
    const lastAssistant = [...conv.messages].reverse().find((m) => m.role === "assistant");
    const loopWithoutThinking = !!lastAssistant && conv.messages[conv.messages.length - 1]?.role === "user" && conv.messages[conv.messages.length - 1].content.some((b) => b.type === "tool_result") && lastAssistant.content[0]?.type !== "thinking" && lastAssistant.content[0]?.type !== "redacted_thinking";
    let budget = plan.budget;
    if (budget >= maxTokens) {
      if (p.maxTokens === undefined) maxTokens = Math.min(cap, budget + 8192);
      if (budget >= maxTokens) budget = maxTokens - 1024;
    }
    if (budget < 1024 || loopWithoutThinking) {
      pushDrop(req, "reasoning.enabled", loopWithoutThinking ? "Thinking can't start in the middle of a tool loop; it turns on with the next message" : "Max tokens is too small for thinking");
      plan.on = false;
      plan.thinking = undefined;
      plan.effort = undefined;
    } else plan.thinking = { type: "enabled", budget_tokens: budget };
  }

  // system
  const systemText = [req.system, ...conv.systemExtra].filter((s) => s && s.trim());
  const system: Json[] = systemText.map((text) => ({ type: "text", text }));
  const rf = p.responseFormat;
  const structured = !!rf && rf.type === "json_schema" && kind === "anthropic" && prof.structured && !fx.has("noOutputFormat");
  if (rf && !structured) {
    const schema = rf.type === "json_schema" ? `\nThe JSON must match this JSON Schema:\n${JSON.stringify(rf.schema)}` : "";
    system.push({ type: "text", text: `Respond with a single valid JSON object only, without code fences or any other text.${schema}` });
  }

  // tools
  const tools: Json[] = [];
  const eager = req.stream && kind === "anthropic" && prof.eager && !fx.has("noEager");
  for (const t of req.tools) {
    const strict = !!t.strict && kind === "anthropic" && prof.structured && !fx.has("noStrictTools");
    const tool: Json = { name: t.name, input_schema: strict ? closeObjects(sanitizeSchema(t.parameters, "anthropic")) : sanitizeSchema(t.parameters, "anthropic") };
    if (t.description) tool.description = t.description;
    if (strict) {
      tool.strict = true;
      features.add("strict");
    }
    if (eager) {
      tool.eager_input_streaming = true;
      features.add("eager");
    }
    tools.push(tool);
  }
  let stubTools = false;
  if (!tools.length && conv.hasToolBlocks) {
    // the history has tool blocks: Anthropic requires `tools`; declare the used names, forbid calls
    const names = new Set<string>();
    for (const m of req.messages) for (const tc of m.toolCalls ?? []) if (tc.function.name) names.add(tc.function.name);
    for (const name of names) tools.push({ name, description: "Not available in this request.", input_schema: { type: "object", properties: {} } });
    stubTools = tools.length > 0;
  }
  if (webOn) {
    const meta = metaOf(req);
    const pinned = typeof meta.webSearchToolVersion === "string" && meta.webSearchToolVersion.trim() ? meta.webSearchToolVersion.trim() : "";
    const type = pinned || (prof.newWebSearch && !fx.has("oldWebSearch") ? "web_search_20260209" : "web_search_20250305");
    if (type.includes("2026")) features.add("webNew");
    tools.push({ type, name: "web_search" });
  }

  const promptCache = p.promptCache !== false && SYSTEMISH(kind);
  let breakpoints = 0;
  if (promptCache) {
    if (tools.length) {
      tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: "ephemeral" } };
      breakpoints++;
    }
    if (system.length) {
      system[system.length - 1] = { ...system[system.length - 1], cache_control: { type: "ephemeral" } };
      breakpoints++;
    }
    markUserBreakpoints(conv.messages, Math.min(2, 4 - breakpoints));
  }

  const body: Json = { model: req.modelId, max_tokens: maxTokens };
  if (system.length) body.system = system;
  body.messages = conv.messages;
  if (tools.length) body.tools = tools;

  // tool choice
  if (stubTools) body.tool_choice = { type: "none" };
  else if (req.tools.length) {
    let tc: Json | undefined;
    const choice = p.toolChoice;
    if (choice === "auto") tc = { type: "auto" };
    else if (choice === "none") tc = { type: "none" };
    else if (choice === "required") tc = { type: "any" };
    else if (choice && typeof choice === "object") tc = { type: "tool", name: choice.name };
    if (tc && (tc.type === "any" || tc.type === "tool")) {
      if (plan.on || !prof.forcedTool || fx.has("noForcedTool")) {
        pushDrop(req, "tool_choice", plan.on ? "Claude can't be forced to call a tool while thinking" : "This model can't be forced to call a tool");
        tc = { type: "auto" };
      } else features.add("forcedTool");
    }
    if (p.parallelToolCalls === false && tc?.type !== "none") tc = { ...(tc ?? { type: "auto" }), disable_parallel_tool_use: true };
    if (tc) body.tool_choice = tc;
  }

  // thinking + effort
  if (plan.thinking) {
    body.thinking = plan.thinking;
    const t = plan.thinking.type;
    if (t === "adaptive") features.add("adaptive");
    if (t === "enabled") features.add("budget");
    if (t === "disabled" || t === "between_tools") features.add("disabled");
    if (plan.thinking.display !== undefined) features.add("display");
    if (plan.binding) features.add("binding");
  }
  const outputConfig: Json = {};
  if (plan.effort) {
    let effort = plan.effort;
    if (plan.thinking?.type === "between_tools" || plan.thinking?.type === "disabled") effort = clampEffort(effort, ["low", "medium", "high"]);
    outputConfig.effort = effort;
    features.add("effort");
  }
  if (structured && rf?.type === "json_schema") {
    outputConfig.format = { type: "json_schema", schema: closeObjects(rf.schema) };
    features.add("outputFormat");
  }
  if (Object.keys(outputConfig).length) body.output_config = outputConfig;

  // sampling
  const samplingOk = prof.sampling && !fx.has("noSampling");
  const reason = "Not accepted by this model";
  if (!samplingOk) {
    if (p.temperature !== undefined) pushDrop(req, "temperature", reason);
    if (p.topP !== undefined) pushDrop(req, "top_p", reason);
    if (p.topK !== undefined) pushDrop(req, "top_k", reason);
  } else if (plan.on) {
    if (p.temperature !== undefined) pushDrop(req, "temperature", "Not sent while Claude is thinking");
    if (p.topK !== undefined) pushDrop(req, "top_k", "Not sent while Claude is thinking");
    if (p.topP !== undefined) {
      if (p.topP >= 0.95 && p.topP <= 1) body.top_p = p.topP;
      else pushDrop(req, "top_p", "Must be between 0.95 and 1 while Claude is thinking");
    }
  } else {
    if (p.temperature !== undefined) body.temperature = Math.min(1, Math.max(0, p.temperature));
    if (p.topP !== undefined) {
      if (p.temperature !== undefined && prof.claude) pushDrop(req, "top_p", "Claude takes only one of temperature and top_p");
      else body.top_p = p.topP;
    }
    if (p.topK !== undefined) body.top_k = Math.max(0, Math.round(p.topK));
  }
  if (body.temperature !== undefined || body.top_p !== undefined || body.top_k !== undefined) features.add("sampling");

  if (p.stop?.length) body.stop_sequences = p.stop.slice(0, 8);
  if (p.user !== undefined && p.user !== "") body.metadata = { user_id: p.user };
  const tier = serviceTier(p.serviceTier);
  if (tier) body.service_tier = tier;
  else if (p.serviceTier) pushDrop(req, "service_tier", "Anthropic takes auto or standard_only");
  body.stream = !!req.stream;

  deepMerge(body, bodyPassthrough(req.passthrough));
  deepMerge(body, req.extraBody);

  // headers
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: req.stream ? "text/event-stream" : "application/json",
    ...(ctx.def.staticHeaders ?? {}),
    ...(ctx.cfg.headers ?? {}),
  };
  if (!headerValue(headers, "anthropic-version")) headers["anthropic-version"] = DEFAULT_VERSION;
  const betas = new Set<string>();
  const addBetas = (v: unknown) => {
    for (const b of String(v ?? "").split(",")) if (b.trim()) betas.add(b.trim());
  };
  addBetas(headerValue(headers, "anthropic-beta"));
  for (const k of Object.keys(headers)) if (k.toLowerCase() === "anthropic-beta") delete headers[k];
  const extra = req.passthrough.$headers;
  if (isPlainObject(extra)) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined || v === "") continue;
      if (k.toLowerCase() === "anthropic-beta") addBetas(v);
      else headers[k] = String(v);
    }
  }
  if (plan.binding) betas.add(BINDING_BETA);
  if (betas.size) headers["anthropic-beta"] = [...betas].join(",");
  // LM Studio / Ollama's /v1/messages want a non-empty x-api-key even without auth (removed by Rust when a key is set)
  if ((kind === "lmstudio" || kind === "ollama") && !headerValue(headers, "x-api-key")) headers["x-api-key"] = kind;

  remember({ key, modelId: req.modelId, convId: req.convId, features, at: Date.now() });

  return {
    url: joinUrl(ctx.baseUrl, ctx.def.paths.anthropic ?? "/messages"),
    method: "POST",
    headers,
    body: JSON.stringify(body),
    framing: "sse",
    auth: { providerId: ctx.cfg.id, style: ctx.def.auth },
    debugBody: redactForDebug(body),
  };
}

/* ───────────────────────── stream normalisation */

interface BlockState {
  type: string;
  text: string;
  signature?: string;
  json: string;
  /** tool_use: index into tools */
  tool?: number;
  /** server blocks kept verbatim */
  raw?: Json;
  citations: unknown[];
  /** chars of text emitted so far for this block */
  emittedArgs: number;
}

interface Usage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  thinking?: number;
}

const STOP_MAP: Record<string, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  refusal: "content_filter",
  pause_turn: "pause_turn",
};

function serverStatus(name: string): string {
  if (/web_search/.test(name)) return "Searching the web…";
  if (/web_fetch/.test(name)) return "Reading a web page…";
  if (/code_execution|bash|text_editor/.test(name)) return "Running code…";
  return `Using ${name}…`;
}

function citationAnnotation(c: unknown): Annotation | null {
  const r = asRecord(c);
  if (!r) return null;
  const url = asString(r.url);
  if (url) {
    const uc: NonNullable<Annotation["url_citation"]> = { url };
    const title = asString(r.title);
    if (title) uc.title = title;
    const cited = asString(r.cited_text);
    if (cited) uc.content = cited;
    return { type: "url_citation", url_citation: uc };
  }
  return { type: "citation", citation: r };
}

export class AnthropicParser implements StreamParser {
  private blocks = new Map<number, BlockState>();
  private tools: ToolCall[] = [];
  private layout: LayoutItem[] = [];
  private usage: Usage = {};
  private readonly base: Partial<MessageStats>;
  private stopReason: string | null = null;
  private stopDetails: Json | undefined;
  private started = false;
  private stopped = false;
  private layoutEmitted = false;
  private content = "";
  private details: ReasoningDetail[] = [];
  private readonly salt = Math.random().toString(36).slice(2, 8);
  private readonly continuations: number;

  constructor(private readonly req: ChatRequest) {
    const meta = metaOf(req);
    this.base = (asRecord(meta.usageBase) as Partial<MessageStats> | undefined) ?? {};
    this.continuations = asNumber(meta.continuation) ?? 0;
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

  handle(j: Json, type: string): ParserOut[] {
    switch (type) {
      case "message_start":
        return this.onMessageStart(asRecord(j.message) ?? {});
      case "content_block_start":
        return this.onBlockStart(asNumber(j.index) ?? this.blocks.size, asRecord(j.content_block) ?? {});
      case "content_block_delta":
        return this.onBlockDelta(asNumber(j.index) ?? 0, asRecord(j.delta) ?? {});
      case "content_block_stop":
        return this.onBlockStop(asNumber(j.index) ?? 0);
      case "message_delta":
        return this.onMessageDelta(asRecord(j.delta) ?? {}, asRecord(j.usage));
      case "message_stop":
        return this.onMessageStop();
      case "error":
        throw errorFromObject(j, null);
      default:
        return [];
    }
  }

  private usageMeta(): Partial<MessageStats> {
    const u = this.usage;
    const b = this.base;
    const m: Partial<MessageStats> = {};
    if (u.input !== undefined || u.cacheRead !== undefined || u.cacheWrite !== undefined) {
      m.promptTokens = (b.promptTokens ?? 0) + (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      m.cachedTokens = (b.cachedTokens ?? 0) + (u.cacheRead ?? 0);
      m.cacheWriteTokens = (b.cacheWriteTokens ?? 0) + (u.cacheWrite ?? 0);
    }
    if (u.output !== undefined) m.completionTokens = (b.completionTokens ?? 0) + u.output;
    if (u.thinking !== undefined) m.reasoningTokens = (b.reasoningTokens ?? 0) + u.thinking;
    return m;
  }

  private readUsage(r: Json | undefined): void {
    if (!r) return;
    const set = (k: keyof Usage, v: unknown) => {
      const n = asNumber(v);
      if (n !== undefined) this.usage[k] = n;
    };
    set("input", r.input_tokens);
    set("output", r.output_tokens);
    set("cacheRead", r.cache_read_input_tokens);
    set("cacheWrite", r.cache_creation_input_tokens);
    const otd = asRecord(r.output_tokens_details);
    set("thinking", otd?.thinking_tokens ?? otd?.reasoning_tokens);
  }

  private onMessageStart(msg: Json): ParserOut[] {
    this.started = true;
    const meta: Partial<MessageStats> = {};
    const model = asString(msg.model);
    if (model) meta.model = model;
    const id = asString(msg.id);
    if (id) meta.generationId = id;
    this.readUsage(asRecord(msg.usage));
    Object.assign(meta, this.usageMeta());
    return Object.keys(meta).length ? [{ meta }] : [];
  }

  private snapshotTools(): ToolCall[] {
    return this.tools.map((t, i) => ({ id: t.id || `toolu_${this.salt}_${i}`, type: "function" as const, function: { ...t.function } }));
  }

  private onBlockStart(index: number, cb: Json): ParserOut[] {
    const type = asString(cb.type) ?? "text";
    const st: BlockState = { type, text: "", json: "", citations: [], emittedArgs: 0 };
    this.blocks.set(index, st);
    const out: ParserOut[] = [];
    switch (type) {
      case "text": {
        const text = asString(cb.text) ?? "";
        for (const c of asArray(cb.citations)) st.citations.push(c);
        if (text) {
          st.text = text;
          this.content += text;
          out.push({ delta: { content: text } });
        }
        break;
      }
      case "thinking": {
        st.text = asString(cb.thinking) ?? "";
        st.signature = asString(cb.signature);
        if (st.text) out.push({ delta: { reasoning: st.text } });
        break;
      }
      case "redacted_thinking": {
        const data = asString(cb.data) ?? "";
        const d: ReasoningDetail = { type: "reasoning.encrypted", data, format: ANTHROPIC_FORMAT, index };
        this.details.push(d);
        this.layout.push({ k: "th" });
        out.push({ delta: { reasoningDetails: [d] } });
        break;
      }
      case "tool_use": {
        const id = asString(cb.id) ?? "";
        st.tool = this.tools.length;
        this.tools.push({ id: id || `toolu_${this.salt}_${st.tool}`, type: "function", function: { name: asString(cb.name) ?? "", arguments: "" } });
        const input = asRecord(cb.input);
        if (input && Object.keys(input).length) st.json = JSON.stringify(input);
        this.layout.push({ k: "tu", id: this.tools[st.tool].id });
        out.push({ delta: { toolCalls: this.snapshotTools() } });
        break;
      }
      default: {
        // server tools and their results (server_tool_use, web_search_tool_result, web_fetch_tool_result, code execution…)
        st.raw = { ...cb };
        if (type === "server_tool_use" || type === "mcp_tool_use") {
          const name = asString(cb.name) ?? "tool";
          const input = asRecord(cb.input);
          if (input && Object.keys(input).length) st.json = JSON.stringify(input);
          out.push({ status: serverStatus(name) });
        } else if (type === "web_search_tool_result") {
          const anns: Annotation[] = [];
          for (const r of asArray(cb.content)) {
            const rr = asRecord(r);
            const url = asString(rr?.url);
            if (!url) continue;
            const uc: NonNullable<Annotation["url_citation"]> = { url };
            const title = asString(rr?.title);
            if (title) uc.title = title;
            anns.push({ type: "url_citation", url_citation: uc });
          }
          if (anns.length) out.push({ delta: { annotations: anns } });
        }
      }
    }
    return out;
  }

  private onBlockDelta(index: number, d: Json): ParserOut[] {
    let st = this.blocks.get(index);
    const dt = asString(d.type) ?? "";
    if (!st) {
      st = { type: dt === "thinking_delta" || dt === "signature_delta" ? "thinking" : dt === "input_json_delta" ? "tool_use" : "text", text: "", json: "", citations: [], emittedArgs: 0 };
      this.blocks.set(index, st);
    }
    switch (dt) {
      case "text_delta": {
        const text = asString(d.text) ?? "";
        if (!text) return [];
        st.text += text;
        this.content += text;
        return [{ delta: { content: text } }];
      }
      case "thinking_delta": {
        const text = asString(d.thinking) ?? "";
        if (!text) return [];
        st.text += text;
        return [{ delta: { reasoning: text } }];
      }
      case "signature_delta":
        st.signature = (st.signature ?? "") + (asString(d.signature) ?? "");
        return [];
      case "input_json_delta": {
        st.json += asString(d.partial_json) ?? "";
        if (st.tool === undefined) return [];
        this.tools[st.tool].function.arguments = st.json;
        if (st.json.length - st.emittedArgs < TOOL_SNAPSHOT_STEP) return [];
        st.emittedArgs = st.json.length;
        return [{ delta: { toolCalls: this.snapshotTools() } }];
      }
      case "citations_delta": {
        const c = d.citation;
        if (c === undefined) return [];
        st.citations.push(c);
        const a = citationAnnotation(c);
        return a ? [{ delta: { annotations: [a] } }] : [];
      }
      default:
        return [];
    }
  }

  private onBlockStop(index: number): ParserOut[] {
    const st = this.blocks.get(index);
    if (!st) return [];
    this.blocks.delete(index);
    switch (st.type) {
      case "text":
        if (st.text) this.layout.push(st.citations.length ? { k: "tx", n: st.text.length, c: st.citations } : { k: "tx", n: st.text.length });
        return [];
      case "thinking": {
        const d: ReasoningDetail = { type: "reasoning.text", text: st.text, format: ANTHROPIC_FORMAT, index };
        if (st.signature) d.signature = st.signature;
        this.details.push(d);
        this.layout.push({ k: "th" });
        return [{ delta: { reasoningDetails: [d] } }];
      }
      case "redacted_thinking":
        return [];
      case "tool_use": {
        if (st.tool === undefined) return [];
        const t = this.tools[st.tool];
        t.function.arguments = st.json.trim() ? st.json : "{}";
        return [{ delta: { toolCalls: this.snapshotTools() } }];
      }
      default: {
        if (st.raw) {
          if (st.json.trim()) {
            try {
              st.raw.input = JSON.parse(st.json);
            } catch {
              /* keep the start block's input */
            }
          }
          this.layout.push({ k: "raw", b: st.raw });
        }
        return [];
      }
    }
  }

  private onMessageDelta(delta: Json, usage: Json | undefined): ParserOut[] {
    const meta: Partial<MessageStats> = {};
    const sr = asString(delta.stop_reason);
    if (sr) {
      this.stopReason = sr;
      meta.nativeFinishReason = sr;
      meta.finishReason = STOP_MAP[sr] ?? sr;
      if (sr === "end_turn" && this.tools.length) meta.finishReason = "tool_calls";
    }
    this.stopDetails = asRecord(delta.stop_details);
    this.readUsage(usage);
    Object.assign(meta, this.usageMeta());
    const out: ParserOut[] = [];
    if (sr === "refusal" && !this.content.trim()) {
      const cat = asString(this.stopDetails?.category);
      const text = `_Claude declined to answer this request${cat ? ` (${cat})` : ""}._`;
      this.content += text;
      this.layout.push({ k: "tx", n: text.length });
      out.push({ delta: { content: text } });
    }
    if (Object.keys(meta).length) out.push({ meta });
    return out;
  }

  private needsLayout(): boolean {
    if (this.layout.some((it) => it.k === "raw" || (it.k === "tx" && it.c?.length))) return true;
    if (this.stopReason === "pause_turn") return true;
    // canonical order (what the fallback rebuilds): thinking*, at most one text, tool_use*
    const seq = this.layout.map((it) => (it.k === "th" ? "a" : it.k === "tx" ? "b" : "c")).join("");
    return !/^a*b?c*$/.test(seq);
  }

  private finishLayout(): ParserOut[] {
    if (this.layoutEmitted) return [];
    this.layoutEmitted = true;
    if (!this.needsLayout()) return [];
    const d = layoutDetail(this.layout);
    this.details.push(d);
    return [{ delta: { reasoningDetails: [d] } }];
  }

  private onMessageStop(): ParserOut[] {
    this.stopped = true;
    return this.finishLayout();
  }

  end(): ParserOut[] {
    if (!this.started && !this.stopReason) throw new ProviderError("The provider sent an empty response.", null, "server", true, null);
    if (!this.stopped && !this.stopReason) throw new ProviderError("The response ended before the model finished (connection dropped).", null, "network", true, null);
    return this.finishLayout();
  }

  /**
   * After `pause_turn` (server tools hit their iteration limit): the request that lets the model continue its turn
   * (history + the partial assistant message, no new user turn). null when no continuation is needed or allowed.
   */
  continuation(): ChatRequest | null {
    if (this.stopReason !== "pause_turn" || this.continuations >= MAX_CONTINUATIONS) return null;
    const prev = this.req.messages[this.req.messages.length - 1];
    const msg: ChatMessage = {
      id: `${this.req.convId ?? "conv"}-pause-${this.continuations + 1}`,
      convId: this.req.convId ?? "",
      parentId: prev?.id ?? null,
      seq: (prev?.seq ?? 0) + 1,
      role: "assistant",
      content: this.content,
      createdAt: Date.now(),
      reasoningDetails: [...this.details],
      stats: { providerId: this.req.providerId, dialect: "anthropic" },
    };
    if (this.tools.length) msg.toolCalls = this.snapshotTools();
    const usageBase: Partial<MessageStats> = { ...this.base, ...this.usageMeta() };
    const meta = { ...metaOf(this.req), usageBase, continuation: this.continuations + 1 };
    return { ...this.req, messages: [...this.req.messages, msg], passthrough: { ...this.req.passthrough, $meta: meta } };
  }
}

function createParser(req: ChatRequest): AnthropicParser {
  return new AnthropicParser(req);
}

function parseResponse(json: unknown, req: ChatRequest): ParserOut[] {
  const r = asRecord(json);
  if (!r) return [];
  if (r.type === "error" || (r.error && !r.content)) throw errorFromObject(r, null);
  const p = createParser(req);
  const out: ParserOut[] = [];
  const { content, stop_reason, usage, ...rest } = r;
  out.push(...p.handle({ type: "message_start", message: { ...rest, usage } }, "message_start"));
  asArray(content).forEach((b, i) => {
    const block = asRecord(b) ?? {};
    // complete blocks: text, thinking (+ signature) and tool input arrive with the start event
    out.push(...p.handle({ type: "content_block_start", index: i, content_block: block }, "content_block_start"));
    out.push(...p.handle({ type: "content_block_stop", index: i }, "content_block_stop"));
  });
  out.push(...p.handle({ type: "message_delta", delta: { stop_reason, stop_details: r.stop_details }, usage }, "message_delta"));
  out.push(...p.handle({ type: "message_stop" }, "message_stop"));
  return [...out, ...p.end()];
}

/** Optional hook (not part of the frozen DialectAdapter contract): see AnthropicParser.continuation. */
export interface ContinuableParser extends StreamParser {
  continuation(): ChatRequest | null;
}

export const anthropicAdapter: DialectAdapter = {
  dialect: "anthropic",
  buildRequest,
  createParser,
  parseResponse,
  parseError,
};

// re-exported for tests and diagnostics
export { buildRequest as buildAnthropicRequest, parseError as parseAnthropicError };
