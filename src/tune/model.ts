// Pure Tune/Info logic (P15): "set" semantics over ParamState.enabled, resets, section filtering by provider kind and
// support level, Basics mappings (Thinking, Response format), OpenRouter endpoint routing edits, dynamic options,
// inherited instruction sources and their edit targets, and Info statistics. No React, no stores.
import type { ContextBreakdown, ContextPart } from "../core/engine";
import type { ChatMessage, Endpoint, ModelInfo, ParamState, ProviderConfig, ProviderInfo, ProviderKind } from "../core/types";
import { fmtTokens, perMillion } from "../core/format";
import { countChanged, countChangedCached, DIALECT_LABEL, extraBodySet, isSet, valueEquals } from "./basic";
import { DEFAULT_ON, GROUPS, PARAMS, PARAM_BY_KEY, type ParamSpec } from "../params/schema";
import { coerceValue, defaultParamState, isPlainObject, normalizeParamState, parseExtraBody, toList } from "../params/state";
import { supportFor, type SupportInfo } from "../params/support";

export { countChanged, countChangedCached, DIALECT_LABEL, extraBodySet, isSet, valueEquals };

/* ───────────────────────── value helpers */

function cloneValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => cloneValue(x));
  if (v && typeof v === "object") return JSON.parse(JSON.stringify(v));
  return v;
}

export function extraBodyError(text: string | undefined): string | null {
  try {
    parseExtraBody(text ?? "");
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export function changedKeys(state: ParamState, keys: readonly string[] = PARAMS.map((p) => p.key)): string[] {
  return keys.filter((k) => isSet(state, k));
}

/** Sets a value; the param becomes "set" (sent). */
export function setParam(state: ParamState, key: string, value: unknown): ParamState {
  return { ...state, values: { ...state.values, [key]: value }, enabled: { ...state.enabled, [key]: true } };
}

/** Back to Auto: enabled flag as in a fresh state (on only for DEFAULT_ON params) and the spec's default value. */
export function resetParams(state: ParamState, keys: readonly string[]): ParamState {
  const enabled = { ...state.enabled };
  const values = { ...state.values };
  for (const k of keys) {
    const spec = PARAM_BY_KEY[k];
    enabled[k] = DEFAULT_ON.has(k);
    if (spec) values[k] = cloneValue(spec.default);
  }
  return { ...state, enabled, values };
}

export function resetParam(state: ParamState, key: string): ParamState {
  return resetParams(state, [key]);
}

/** Every param back to Auto and an empty extra body. */
export function resetAll(): ParamState {
  return defaultParamState();
}

/** A list param: an empty list resets it to Auto. */
export function setList(state: ParamState, key: string, list: string[]): ParamState {
  return list.length ? setParam(state, key, list) : resetParam(state, key);
}

/** Current list value of a list/multiselect param ([] when unset). */
export function listOf(state: ParamState, key: string): string[] {
  if (!state.enabled[key]) return [];
  return toList(state.values[key], key === "stop");
}

/* ───────────────────────── provider kind */

const KINDS: ReadonlySet<string> = new Set<ProviderKind>([
  "openrouter", "openai", "anthropic", "google", "xai", "groq", "deepseek", "mistral", "together", "fireworks", "cerebras",
  "ollama", "lmstudio", "openai-compatible", "anthropic-compatible",
]);

/** Provider kind of a configured provider id (built-in ids fall back to their own kind). */
export function kindOfProvider(providerId: string, configs: readonly ProviderConfig[]): ProviderKind | undefined {
  const cfg = configs.find((p) => p.id === providerId);
  if (cfg) return cfg.kind;
  return KINDS.has(providerId) ? (providerId as ProviderKind) : undefined;
}

/** A model we know nothing about (not in the catalog, or capabilities defaulted). */
export function isUnknownModel(model: ModelInfo | undefined): boolean {
  return !model || !model.caps || model.caps.source === "default";
}

export const UNKNOWN_CAPS_NOTE = "We don't know which settings this model accepts. Common ones are shown; unsupported ones are dropped by the provider.";

/* ───────────────────────── sections */

export interface SpecContext {
  kind: ProviderKind | undefined;
  model: ModelInfo | undefined;
  endpoints: Endpoint[] | null | undefined;
}

export interface VisibleSpec {
  spec: ParamSpec;
  support: SupportInfo;
}

/** Keys the Basics section renders (in order). Web search's engine is OpenRouter-scoped and only shows when supported. */
export const BASIC_KEYS: readonly string[] = PARAMS.filter((p) => p.tier === "basic").map((p) => p.key);

/** Keys rendered as first-class controls in Tune ▸ Providers (OpenRouter); left out of Advanced to avoid duplicates. */
export const PROVIDER_SECTION_KEYS: readonly string[] = [
  "provider.allow_fallbacks",
  "provider.data_collection",
  "provider.zdr",
  "provider.max_price.prompt",
  "provider.max_price.completion",
  "provider.max_price.request",
  "provider.max_price.image",
];
/** Keys the Providers table edits (also editable as lists in Advanced ▸ Provider Routing). */
export const ENDPOINT_KEYS: readonly string[] = ["provider.order", "provider.ignore"];

export function supportOf(spec: ParamSpec, ctx: SpecContext): SupportInfo {
  if (!ctx.kind) return spec.scope ? { level: "no" } : { level: "unknown" };
  return supportFor(spec, ctx.model, ctx.endpoints ?? null, ctx.kind);
}

/** Out of scope for this provider kind: never shown (its group disappears), even when set ("Not sent" chips reset it). */
export function inScope(spec: ParamSpec, kind: ProviderKind | undefined): boolean {
  if (!spec.scope) return true;
  return !!kind && spec.scope.includes(kind);
}

/**
 * Whether a spec is listed. Out-of-scope specs never are. Unsupported ("no") specs are hidden unless set, or unless the
 * user is filtering or asked to show unsupported ones. Unknown and partial support are shown.
 */
export function isVisible(spec: ParamSpec, support: SupportInfo, state: ParamState, kind: ProviderKind | undefined, opts: { showUnsupported?: boolean; query?: string } = {}): boolean {
  if (!inScope(spec, kind)) return false;
  if (support.level !== "no") return true;
  return isSet(state, spec.key) || !!opts.showUnsupported || !!opts.query?.trim();
}

export function matchesQuery(spec: ParamSpec, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  // every query word must start a word of the label, key, JSON path or group; the help text matches as a whole phrase
  const words = `${spec.label} ${spec.key} ${spec.group} ${spec.path.join(" ")}`.toLowerCase().split(/[^a-z0-9$]+/).filter(Boolean);
  if (q.split(/[^a-z0-9$]+/).filter(Boolean).every((w) => words.some((x) => x.startsWith(w)))) return true;
  return q.length >= 3 && spec.help.toLowerCase().includes(q);
}

export interface AdvancedGroup {
  group: string;
  items: VisibleSpec[];
  changed: number;
}

export interface AdvancedModel {
  groups: AdvancedGroup[];
  /** visible advanced params */
  total: number;
  /** unsupported params hidden by the support filter */
  hidden: number;
  changed: number;
}

/** Advanced section: groups in GROUPS order, filtered by scope, support and the filter box; basic-tier specs excluded. */
export function advancedModel(state: ParamState, ctx: SpecContext, opts: { query?: string; showUnsupported?: boolean } = {}): AdvancedModel {
  const skip = new Set<string>(BASIC_KEYS);
  if (ctx.kind === "openrouter") for (const k of PROVIDER_SECTION_KEYS) skip.add(k);
  const groups: AdvancedGroup[] = [];
  let total = 0;
  let hidden = 0;
  let changed = 0;
  for (const g of GROUPS) {
    const items: VisibleSpec[] = [];
    for (const spec of PARAMS) {
      if (spec.group !== g || skip.has(spec.key)) continue;
      if (!inScope(spec, ctx.kind)) continue;
      const support = supportOf(spec, ctx);
      if (!isVisible(spec, support, state, ctx.kind, opts)) {
        hidden++;
        continue;
      }
      if (!matchesQuery(spec, opts.query ?? "")) continue;
      items.push({ spec, support });
    }
    if (!items.length) continue;
    const c = items.filter((i) => isSet(state, i.spec.key)).length;
    changed += c;
    total += items.length;
    groups.push({ group: g, items, changed: c });
  }
  return { groups, total, hidden, changed };
}

/** Basics: tier "basic" specs that are in scope and not unsupported (or set). */
export function basicSpecs(state: ParamState, ctx: SpecContext): VisibleSpec[] {
  const out: VisibleSpec[] = [];
  for (const key of BASIC_KEYS) {
    const spec = PARAM_BY_KEY[key];
    if (!spec) continue;
    const support = supportOf(spec, ctx);
    if (isVisible(spec, support, state, ctx.kind)) out.push({ spec, support });
  }
  return out;
}

/** "3/5 providers" for partial OpenRouter endpoint support, else null. */
export function partialText(s: SupportInfo): string | null {
  if (s.level !== "partial" || s.supported === undefined || s.total === undefined) return null;
  return `${s.supported}/${s.total} providers`;
}

/** Human JSON path of a spec (shown on hover / in Developer mode). */
export function jsonPath(spec: ParamSpec): string {
  const [root, ...rest] = spec.path;
  if (root === "$plugin") return `plugins[${rest[0]}]${rest.length > 1 ? "." + rest.slice(1).join(".") : ""}`;
  if (root === "$suffix") return "model:<suffix>";
  if (root === "$headers") return `header ${rest.join(".")}`;
  if (root === "$meta") return `adapter option ${rest.join(".")}`;
  return spec.path.join(".");
}

/** Validation message for a param's current value (null = valid). */
export function valueError(spec: ParamSpec, value: unknown): string | null {
  if (spec.kind !== "json") return null;
  if (typeof value === "string" && !value.trim()) return null;
  try {
    coerceValue(spec, value);
    return null;
  } catch (e) {
    return (e instanceof Error ? e.message : String(e)).replace(`${spec.label}: `, "");
  }
}

/* ───────────────────────── Basics: Thinking */

export type ThinkingValue = "auto" | "off" | "on" | string;

export const THINKING_OPTIONS: { value: string; label: string; title: string }[] = [
  { value: "auto", label: "Auto", title: "Model's own behaviour (not sent)" },
  { value: "off", label: "Off", title: "Disable thinking" },
  { value: "low", label: "Low", title: "Little thinking (~20% of max tokens)" },
  { value: "medium", label: "Med", title: "Medium effort (~50% of max tokens)" },
  { value: "high", label: "High", title: "High effort (~80% of max tokens)" },
  { value: "max", label: "Max", title: "Maximum thinking (clamped to what the model offers)" },
];

export function thinkingValue(state: ParamState): ThinkingValue {
  if (state.enabled["reasoning.enabled"] && state.values["reasoning.enabled"] === false) return "off";
  if (state.enabled["reasoning.effort"]) {
    const v = String(state.values["reasoning.effort"] ?? "");
    if (v === "none") return "off";
    if (v) return v;
  }
  if (state.enabled["reasoning.max_tokens"]) return "budget";
  if (state.enabled["reasoning.enabled"]) return "on";
  return "auto";
}

export function setThinking(state: ParamState, v: ThinkingValue): ParamState {
  if (v === "auto") return resetParams(state, ["reasoning.enabled", "reasoning.effort", "reasoning.max_tokens"]);
  if (v === "off") return setParam(resetParams(state, ["reasoning.effort", "reasoning.max_tokens"]), "reasoning.enabled", false);
  if (v === "on") return setParam(resetParams(state, ["reasoning.effort", "reasoning.max_tokens"]), "reasoning.enabled", true);
  if (v === "budget") return state;
  return setParam(resetParams(state, ["reasoning.enabled", "reasoning.max_tokens"]), "reasoning.effort", v);
}

/** Options for the Thinking segmented control, including the current value when it isn't one of the standard ones. */
export function thinkingOptions(current: ThinkingValue): { value: string; label: string; title: string }[] {
  if (THINKING_OPTIONS.some((o) => o.value === current)) return THINKING_OPTIONS;
  const label = current === "on" ? "On" : current === "budget" ? "Budget" : current === "xhigh" ? "X-High" : current.charAt(0).toUpperCase() + current.slice(1);
  const title = current === "budget" ? "A thinking-token budget is set in Advanced ▸ Reasoning" : `Effort "${current}"`;
  return [...THINKING_OPTIONS, { value: current, label, title }];
}

/* ───────────────────────── Basics: Response format */

export type ResponseFormatMode = "text" | "json" | "schema";

export const JSON_OBJECT_FORMAT = '{\n  "type": "json_object"\n}';

function schemaTemplate(): string {
  const spec = PARAM_BY_KEY["response_format"];
  const t = spec?.templates?.find((x) => /schema/i.test(x.label));
  return t?.value ?? '{\n  "type": "json_schema",\n  "json_schema": { "name": "answer", "schema": { "type": "object" } }\n}';
}

function parsedFormat(value: unknown): Record<string, unknown> | null {
  if (isPlainObject(value)) return value;
  if (typeof value !== "string") return null;
  try {
    const v: unknown = JSON.parse(value);
    return isPlainObject(v) ? v : null;
  } catch {
    return null;
  }
}

export function responseFormatMode(state: ParamState): ResponseFormatMode {
  if (!state.enabled["response_format"]) return "text";
  const v = parsedFormat(state.values["response_format"]);
  if (v?.type === "json_object") return "json";
  if (v?.type === "text") return "text";
  return "schema";
}

export function setResponseFormat(state: ParamState, mode: ResponseFormatMode): ParamState {
  if (mode === "text") return resetParam(state, "response_format");
  if (mode === "json") return setParam(state, "response_format", JSON_OBJECT_FORMAT);
  if (responseFormatMode(state) === "schema") return state;
  return setParam(state, "response_format", schemaTemplate());
}

/* ───────────────────────── Basics: max tokens */

/** Upper bound for the max-tokens slider: endpoints' largest output limit, then the model's, then its context. */
export function maxTokensLimit(model: ModelInfo | undefined, endpoints: Endpoint[] | null | undefined): number {
  const epMax = Math.max(0, ...(endpoints ?? []).map((e) => e.max_completion_tokens ?? 0));
  return epMax || model?.top_provider?.max_completion_tokens || model?.caps?.maxOutput || model?.context_length || model?.caps?.contextLength || 32768;
}

/* ───────────────────────── OpenRouter endpoints */

export interface EndpointRouting {
  /** index in provider.order, -1 if absent */
  position: number;
  /** first in provider.order */
  pinned: boolean;
  ignored: boolean;
}

function slugOf(tag: string): string {
  return tag.split("/")[0];
}

export function endpointRouting(state: ParamState, tag: string): EndpointRouting {
  const order = listOf(state, "provider.order");
  const ignore = listOf(state, "provider.ignore");
  const position = order.indexOf(tag);
  return { position, pinned: position === 0, ignored: ignore.includes(tag) || ignore.includes(slugOf(tag)) };
}

function withoutIgnore(state: ParamState, tag: string): ParamState {
  const ignore = listOf(state, "provider.ignore");
  const next = ignore.filter((t) => t !== tag && t !== slugOf(tag));
  return next.length === ignore.length ? state : setList(state, "provider.ignore", next);
}

/** Pin first: moves the endpoint to the front of provider.order (again = unpin). Un-ignores it. */
export function pinFirst(state: ParamState, tag: string): ParamState {
  const order = listOf(state, "provider.order");
  const next = order[0] === tag ? order.slice(1) : [tag, ...order.filter((t) => t !== tag)];
  return withoutIgnore(setList(state, "provider.order", next), tag);
}

/** Prefer: appends to provider.order (again = remove). Un-ignores it. */
export function togglePrefer(state: ParamState, tag: string): ParamState {
  const order = listOf(state, "provider.order");
  const next = order.includes(tag) ? order.filter((t) => t !== tag) : [...order, tag];
  return withoutIgnore(setList(state, "provider.order", next), tag);
}

/** Ignore: adds to provider.ignore (again = remove) and drops it from provider.order. */
export function toggleIgnore(state: ParamState, tag: string): ParamState {
  const ignore = listOf(state, "provider.ignore");
  const isIgnored = ignore.includes(tag) || ignore.includes(slugOf(tag));
  if (isIgnored) return setList(state, "provider.ignore", ignore.filter((t) => t !== tag && t !== slugOf(tag)));
  const order = listOf(state, "provider.order");
  const s = order.includes(tag) ? setList(state, "provider.order", order.filter((t) => t !== tag)) : state;
  return setList(s, "provider.ignore", [...ignore, tag]);
}

export type EndpointSort = "price" | "throughput" | "latency" | "uptime" | "context";

export const ENDPOINT_SORTS: { value: EndpointSort; label: string }[] = [
  { value: "price", label: "price" },
  { value: "throughput", label: "speed" },
  { value: "latency", label: "latency" },
  { value: "uptime", label: "uptime" },
  { value: "context", label: "context" },
];

/** USD per 1M tokens from an OpenRouter per-token price string. */
export function perM(price: string | undefined): number | undefined {
  if (price === undefined || price === null || price === "") return undefined;
  const n = parseFloat(price);
  return Number.isFinite(n) ? n * 1_000_000 : undefined;
}

function endpointCost(e: Endpoint): number {
  const i = perM(e.pricing?.prompt) ?? Infinity;
  const o = perM(e.pricing?.completion) ?? Infinity;
  return i + o * 3;
}

export function sortEndpoints(eps: readonly Endpoint[], by: EndpointSort): Endpoint[] {
  const val = (e: Endpoint): number => {
    switch (by) {
      case "price":
        return endpointCost(e);
      case "throughput":
        return -(e.throughput_last_30m ?? -Infinity);
      case "latency":
        return e.latency_last_30m ?? Infinity;
      case "uptime":
        return -(e.uptime_last_30m ?? e.uptime_last_1d ?? -Infinity);
      case "context":
        return -(e.context_length ?? 0);
    }
  };
  return [...eps].sort((a, b) => val(a) - val(b) || a.provider_name.localeCompare(b.provider_name));
}

/** Routing warning for provider.order / provider.only lists that match nothing serving the model (port of v0.3). */
export function routingNote(state: ParamState, key: string, endpoints: Endpoint[] | null | undefined): string | null {
  if ((key !== "provider.order" && key !== "provider.only") || !state.enabled[key] || !endpoints?.length) return null;
  const serving = new Set(endpoints.flatMap((e) => [e.tag, slugOf(e.tag)]));
  const list = listOf(state, key);
  const missing = list.filter((t) => !serving.has(t) && !serving.has(slugOf(t)));
  if (!list.length || !missing.length) return null;
  if (missing.length === list.length) {
    const fails = key === "provider.only" || (state.enabled["provider.allow_fallbacks"] && state.values["provider.allow_fallbacks"] === false);
    return `None of these providers serve this model${fails ? " — requests will fail" : " — OpenRouter will fall back to others"}`;
  }
  return `Not serving this model: ${missing.join(", ")}`;
}

/* ───────────────────────── dynamic options */

export interface OptionItem {
  value: string;
  label?: string;
  hint?: string;
  group?: string;
  badge?: string;
  dim?: boolean;
}

export interface OptionsContext {
  endpoints: Endpoint[] | null | undefined;
  orProviders: readonly ProviderInfo[];
  /** catalog models usable as OpenRouter fallbacks */
  models: readonly ModelInfo[];
  state: ParamState;
}

function staticOptions(spec: ParamSpec): OptionItem[] {
  return (spec.options ?? []).map((o) => ({ value: o, hint: spec.optionHelp?.[o] }));
}

export function optionsFor(spec: ParamSpec, ctx: OptionsContext): OptionItem[] {
  const base = staticOptions(spec);
  const eps = ctx.endpoints ?? [];
  switch (spec.dynamic) {
    case "providers": {
      const out: OptionItem[] = [];
      const seen = new Set<string>();
      for (const e of eps) {
        if (seen.has(e.tag)) continue;
        seen.add(e.tag);
        out.push({
          value: e.tag,
          label: e.provider_name + (e.tag.includes("/") ? ` (${e.tag.split("/").slice(1).join("/")})` : ""),
          hint: `${e.tag} · ${e.quantization ?? "?"} · ${perMillion(perM(e.pricing?.prompt))} in / ${perMillion(perM(e.pricing?.completion))} out`,
          group: "Serving this model",
        });
      }
      for (const p of ctx.orProviders) {
        if (seen.has(p.slug)) continue;
        seen.add(p.slug);
        out.push({ value: p.slug, label: p.name, hint: p.slug + (p.headquarters ? ` · HQ ${p.headquarters}` : ""), group: "All providers", dim: eps.length > 0 });
      }
      return out;
    }
    case "models":
      return ctx.models.map((m) => ({
        value: m.id,
        label: m.name,
        hint: `${m.id} · ${fmtTokens(m.context_length ?? m.caps?.contextLength)} ctx · ${perMillion(m.price?.input)} in / ${perMillion(m.price?.output)} out`,
      }));
    case "tools": {
      let names: string[] = [];
      try {
        const raw = ctx.state.values["tools"];
        const tools: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(tools)) {
          names = tools
            .map((t: unknown) => (isPlainObject(t) && isPlainObject(t.function) && typeof t.function.name === "string" ? t.function.name : null))
            .filter((n): n is string => !!n);
        }
      } catch {
        /* invalid tools JSON: offer the basic modes only */
      }
      return [
        ...base.map((o) => ({ ...o, group: "Mode" })),
        ...names.map((n) => ({ value: JSON.stringify({ type: "function", function: { name: n } }), label: `function: ${n}`, hint: "Force this tool", group: "Force a tool (from Tools)" })),
      ];
    }
    case "quantizations": {
      const counts = new Map<string, number>();
      for (const e of eps) if (e.quantization) counts.set(e.quantization, (counts.get(e.quantization) ?? 0) + 1);
      const badge = (n: number) => `${n} provider${n === 1 ? "" : "s"}`;
      const offered = base.filter((o) => counts.has(o.value)).map((o) => ({ ...o, group: "Offered for this model", badge: badge(counts.get(o.value) ?? 0) }));
      const extra = [...counts.keys()].filter((q) => !base.some((o) => o.value === q)).map((q) => ({ value: q, group: "Offered for this model", badge: badge(counts.get(q) ?? 0) }));
      const rest = base.filter((o) => !counts.has(o.value)).map((o) => ({ ...o, group: eps.length ? "Not offered for this model" : undefined, dim: eps.length > 0 }));
      return [...offered, ...extra, ...rest];
    }
    case "serviceTiers": {
      const tiers = [...new Set(eps.map((e) => e.service_tier).filter((t): t is string => !!t))];
      const extra = tiers.filter((t) => !base.some((o) => o.value === t)).map((t) => ({ value: t, hint: "Reported by a provider for this model" }));
      return [...base, ...extra];
    }
    default:
      return base;
  }
}

/* ───────────────────────── inherited instructions */

export const SOURCE_LABEL: Record<ContextPart["source"], string> = {
  agent: "Agent prompt",
  tools: "Tools prompt",
  global: "Global agent instructions",
  "agents-md": "AGENTS.md",
  workspace: "Workspace instructions",
  computer: "Computer use",
  mcp: "Connectors",
  project: "Project instructions",
  knowledge: "Knowledge",
  memory: "Memory",
  assistant: "Assistant",
  conversation: "Conversation instructions",
  plan: "Plan mode",
};

/** Inherited (read-only) sources in send order; the conversation's own instructions are the editable box itself. */
export function inheritedParts(parts: readonly ContextPart[]): ContextPart[] {
  return parts.filter((p) => p.source !== "conversation");
}

export type EditAction =
  | { kind: "settings"; section: "agent" | "chat-defaults"; anchor?: string; label: string }
  | { kind: "workspace"; path: string; label: string }
  | { kind: "project"; projectId: string; label: string }
  | { kind: "library"; tab: "assistants"; itemId: string; label: string }
  | { kind: "library"; tab: "memory"; label: string }
  | { kind: "file"; path: string; label: string }
  | { kind: "conversation"; label: string };

/** Maps a ContextPart edit target to the action behind its "Edit" link (null = built in, nothing to edit). */
export function editActionFor(target: ContextPart["editTarget"]): EditAction | null {
  if (!target) return null;
  switch (target.kind) {
    case "settings":
      return target.anchor !== undefined
        ? { kind: "settings", section: target.section, anchor: target.anchor, label: "Edit in Settings" }
        : { kind: "settings", section: target.section, label: "Edit in Settings" };
    case "workspace":
      return { kind: "workspace", path: target.path, label: "Edit folder settings" };
    case "project":
      return { kind: "project", projectId: target.projectId, label: "Edit project" };
    case "assistant":
      return { kind: "library", tab: "assistants", itemId: target.assistantId, label: "Edit assistant" };
    case "library":
      return { kind: "library", tab: "memory", label: "Manage memory" };
    case "file":
      return { kind: "file", path: target.path, label: "Open file" };
    case "conversation":
      return { kind: "conversation", label: "Edit" };
  }
}

/* ───────────────────────── Info: context bars */

export interface ContextBar {
  key: string;
  label: string;
  source: ContextPart["source"] | "tool-schemas" | "messages";
  tokens: number;
  /** share of the model context (or of the total when the context is unknown), 0..1 */
  share: number;
}

export interface ContextSummary {
  bars: ContextBar[];
  total: number;
  contextLength?: number;
  /** total / contextLength (null when unknown) */
  used: number | null;
}

export function contextSummary(b: ContextBreakdown): ContextSummary {
  const total = b.totalTokens || b.parts.reduce((s, p) => s + p.tokens, 0) + b.toolsTokens + b.messagesTokens;
  const denom = b.contextLength && b.contextLength > 0 ? b.contextLength : Math.max(total, 1);
  const bars: ContextBar[] = b.parts.map((p, i) => ({ key: `${i}:${p.source}`, label: p.label || SOURCE_LABEL[p.source], source: p.source, tokens: p.tokens, share: p.tokens / denom }));
  bars.push({ key: "tools", label: "Tool definitions", source: "tool-schemas", tokens: b.toolsTokens, share: b.toolsTokens / denom });
  bars.push({ key: "messages", label: "Messages", source: "messages", tokens: b.messagesTokens, share: b.messagesTokens / denom });
  const out: ContextSummary = { bars, total, used: b.contextLength ? total / b.contextLength : null };
  if (b.contextLength) out.contextLength = b.contextLength;
  return out;
}

/* ───────────────────────── Info: conversation stats */

export interface ModelUsage {
  key: string;
  ref?: string;
  model?: string;
  provider?: string;
  replies: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cost: number;
  /** some of the cost was estimated from catalog pricing */
  estimated: boolean;
  /** at least one reply reported a cost */
  hasCost: boolean;
}

export interface ConvStats {
  byModel: ModelUsage[];
  replies: number;
  userMessages: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  cost: number;
  estimated: boolean;
  hasCost: boolean;
  /** average time to first token over replies that reported it */
  avgTtftMs?: number;
}

/** Aggregates every finished assistant reply in a conversation (all branches), grouped by model. */
export function aggregateStats(messages: Iterable<ChatMessage>): ConvStats {
  const by = new Map<string, ModelUsage>();
  let replies = 0;
  let userMessages = 0;
  let toolCalls = 0;
  let ttftSum = 0;
  let ttftN = 0;
  for (const m of messages) {
    if (m.notice || m.pending) continue;
    if (m.role === "user" && !m.summary) userMessages++;
    if (m.role === "tool") toolCalls++;
    if (m.role !== "assistant") continue;
    replies++;
    const st = m.stats;
    if (!st) continue;
    const key = st.ref ?? st.model ?? "unknown";
    let u = by.get(key);
    if (!u) {
      u = { key, ref: st.ref, model: st.model, provider: st.provider, replies: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, cost: 0, estimated: false, hasCost: false };
      by.set(key, u);
    }
    u.replies++;
    u.promptTokens += st.promptTokens ?? 0;
    u.completionTokens += st.completionTokens ?? 0;
    u.reasoningTokens += st.reasoningTokens ?? 0;
    u.cachedTokens += st.cachedTokens ?? 0;
    if (typeof st.cost === "number" && Number.isFinite(st.cost)) {
      u.cost += st.cost;
      u.hasCost = true;
      if (st.costEstimated) u.estimated = true;
    }
    if (typeof st.ttftMs === "number" && st.ttftMs > 0) {
      ttftSum += st.ttftMs;
      ttftN++;
    }
  }
  const byModel = [...by.values()].sort((a, b) => b.cost - a.cost || b.replies - a.replies);
  const out: ConvStats = {
    byModel,
    replies,
    userMessages,
    toolCalls,
    promptTokens: byModel.reduce((s, u) => s + u.promptTokens, 0),
    completionTokens: byModel.reduce((s, u) => s + u.completionTokens, 0),
    cost: byModel.reduce((s, u) => s + u.cost, 0),
    estimated: byModel.some((u) => u.estimated),
    hasCost: byModel.some((u) => u.hasCost),
  };
  if (ttftN) out.avgTtftMs = ttftSum / ttftN;
  return out;
}

/* ───────────────────────── misc */

/** Normalized state for display; memoized by identity so selectors stay cheap. */
const normCache = new WeakMap<object, ParamState>();
export function normalizedParams(state: ParamState | undefined | null): ParamState {
  if (!state) return normalizeParamState(undefined);
  const hit = normCache.get(state);
  if (hit) return hit;
  const n = normalizeParamState(state);
  normCache.set(state, n);
  normCache.set(n, n);
  return n;
}
