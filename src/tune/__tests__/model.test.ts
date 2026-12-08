import { describe, expect, it } from "vitest";
import type { ContextBreakdown, ContextPart } from "../../core/engine";
import type { CanonicalParam, ChatMessage, Endpoint, ModelInfo, ProviderKind } from "../../core/types";
import { GROUPS, PARAMS } from "../../params/schema";
import { defaultParamState } from "../../params/state";
import { defaultCaps } from "../../providers/models";
import { parseTuneSection } from "../focus";
import {
  advancedModel, aggregateStats, basicSpecs, contextSummary, countChanged, countChangedCached, editActionFor, endpointRouting, extraBodySet,
  inheritedParts, isSet, jsonPath, kindOfProvider, listOf, maxTokensLimit, optionsFor, partialText, pinFirst, PROVIDER_SECTION_KEYS, resetAll,
  resetParam, resetParams, responseFormatMode, routingNote, setList, setParam, setResponseFormat, setThinking, sortEndpoints, supportOf,
  thinkingOptions, thinkingValue, toggleIgnore, togglePrefer, valueError,
} from "../model";

function model(over: Partial<ModelInfo> & { params?: CanonicalParam[] | null; reasoning?: boolean } = {}): ModelInfo {
  const caps = defaultCaps();
  caps.source = "provider";
  caps.params = over.params === undefined ? null : over.params;
  caps.reasoning = over.reasoning ? { control: "effort", efforts: ["low", "medium", "high"], canDisable: true, visible: "summary" } : null;
  return { id: "m", name: "M", ref: "x:m", providerId: "x", caps, ...over } as ModelInfo;
}

function ep(tag: string, params: string[], extra: Partial<Endpoint> = {}): Endpoint {
  return { name: tag, provider_name: tag.split("/")[0].toUpperCase(), tag, supported_parameters: params, ...extra };
}

describe("changed counting", () => {
  it("a fresh state has nothing changed", () => {
    const s = defaultParamState();
    expect(countChanged(s)).toBe(0);
    for (const p of PARAMS) expect(isSet(s, p.key)).toBe(false);
  });

  it("counts enabled params, DEFAULT_ON params changed or turned off, and a non-empty extra body", () => {
    let s = defaultParamState();
    s = setParam(s, "temperature", 0.4);
    expect(countChanged(s)).toBe(1);
    s = setParam(s, "stream", false);
    expect(isSet(s, "stream")).toBe(true);
    s = { ...s, enabled: { ...s.enabled, "usage.include": false } };
    expect(isSet(s, "usage.include")).toBe(true);
    expect(countChanged(s)).toBe(3);
    s = { ...s, extraBody: '{ "foo": 1 }' };
    expect(countChanged(s)).toBe(4);
  });

  it("extra body: blank or empty object is not set; invalid text is", () => {
    expect(extraBodySet("{\n  \n}")).toBe(false);
    expect(extraBodySet("")).toBe(false);
    expect(extraBodySet("{}")).toBe(false);
    expect(extraBodySet('{"a":1}')).toBe(true);
    expect(extraBodySet("{ oops")).toBe(true);
  });

  it("memoizes by identity", () => {
    const s = setParam(defaultParamState(), "seed", 1);
    expect(countChangedCached(s)).toBe(1);
    expect(countChangedCached(s)).toBe(1);
    expect(countChangedCached(undefined)).toBe(0);
  });
});

describe("reset semantics (enabled flags)", () => {
  it("resetParam disables and restores the default value", () => {
    const s = resetParam(setParam(defaultParamState(), "top_p", 0.3), "top_p");
    expect(s.enabled.top_p).toBe(false);
    expect(s.values.top_p).toBe(1);
    expect(isSet(s, "top_p")).toBe(false);
  });

  it("resetting a DEFAULT_ON param turns it back on with its default", () => {
    const s = resetParam(setParam(defaultParamState(), "stream", false), "stream");
    expect(s.enabled.stream).toBe(true);
    expect(s.values.stream).toBe(true);
    expect(isSet(s, "stream")).toBe(false);
  });

  it("resetParams resets a section; resetAll returns Auto everywhere", () => {
    let s = setParam(setParam(setParam(defaultParamState(), "top_k", 10), "min_p", 0.1), "seed", 3);
    s = resetParams(s, ["top_k", "min_p"]);
    expect(isSet(s, "top_k")).toBe(false);
    expect(isSet(s, "min_p")).toBe(false);
    expect(isSet(s, "seed")).toBe(true);
    expect(countChanged(resetAll())).toBe(0);
  });

  it("an empty list resets the param", () => {
    let s = setList(defaultParamState(), "stop", ["END"]);
    expect(s.enabled.stop).toBe(true);
    expect(listOf(s, "stop")).toEqual(["END"]);
    s = setList(s, "stop", []);
    expect(s.enabled.stop).toBe(false);
    expect(listOf(s, "stop")).toEqual([]);
  });

  it("Thinking maps to reasoning.enabled / reasoning.effort", () => {
    const s0 = defaultParamState();
    expect(thinkingValue(s0)).toBe("auto");
    const off = setThinking(s0, "off");
    expect(off.enabled["reasoning.enabled"]).toBe(true);
    expect(off.values["reasoning.enabled"]).toBe(false);
    expect(off.enabled["reasoning.effort"]).toBe(false);
    expect(thinkingValue(off)).toBe("off");
    const high = setThinking(off, "high");
    expect(high.enabled["reasoning.enabled"]).toBe(false);
    expect(high.enabled["reasoning.effort"]).toBe(true);
    expect(high.values["reasoning.effort"]).toBe("high");
    expect(thinkingValue(high)).toBe("high");
    const auto = setThinking(setParam(high, "reasoning.max_tokens", 2048), "auto");
    expect(auto.enabled["reasoning.effort"]).toBe(false);
    expect(auto.enabled["reasoning.max_tokens"]).toBe(false);
    expect(thinkingValue(auto)).toBe("auto");
    // non-standard values stay selectable
    const xh = setThinking(s0, "xhigh");
    expect(thinkingOptions(thinkingValue(xh)).map((o) => o.value)).toContain("xhigh");
    expect(thinkingValue(setParam(s0, "reasoning.max_tokens", 4000))).toBe("budget");
  });

  it("Response format modes", () => {
    const s0 = defaultParamState();
    expect(responseFormatMode(s0)).toBe("text");
    const json = setResponseFormat(s0, "json");
    expect(responseFormatMode(json)).toBe("json");
    const schema = setResponseFormat(json, "schema");
    expect(responseFormatMode(schema)).toBe("schema");
    expect(String(schema.values.response_format)).toContain("json_schema");
    // switching to schema again keeps the user's schema
    const edited = setParam(schema, "response_format", '{"type":"json_schema","json_schema":{"name":"x","schema":{}}}');
    expect(setResponseFormat(edited, "schema")).toBe(edited);
    expect(responseFormatMode(setResponseFormat(edited, "text"))).toBe("text");
    expect(valueError(PARAMS.find((p) => p.key === "response_format")!, "{ bad")).toMatch(/invalid JSON/);
  });
});

describe("OpenRouter endpoint routing writes provider.order / provider.ignore", () => {
  it("pin first, prefer and ignore", () => {
    let s = defaultParamState();
    s = togglePrefer(s, "deepinfra");
    s = togglePrefer(s, "together");
    expect(listOf(s, "provider.order")).toEqual(["deepinfra", "together"]);
    s = pinFirst(s, "together");
    expect(listOf(s, "provider.order")).toEqual(["together", "deepinfra"]);
    expect(endpointRouting(s, "together").pinned).toBe(true);
    // pin again = unpin
    s = pinFirst(s, "together");
    expect(listOf(s, "provider.order")).toEqual(["deepinfra"]);
    // ignore removes it from the order
    s = toggleIgnore(s, "deepinfra");
    expect(s.enabled["provider.order"]).toBe(false);
    expect(listOf(s, "provider.ignore")).toEqual(["deepinfra"]);
    expect(endpointRouting(s, "deepinfra/turbo").ignored).toBe(true);
    // preferring an ignored endpoint un-ignores it
    s = togglePrefer(s, "deepinfra");
    expect(s.enabled["provider.ignore"]).toBe(false);
    expect(listOf(s, "provider.order")).toEqual(["deepinfra"]);
    expect(isSet(s, "provider.order")).toBe(true);
  });

  it("sorts endpoints and warns when the order matches nothing serving", () => {
    const eps = [
      ep("a", [], { pricing: { prompt: "0.000003", completion: "0.000015" }, throughput_last_30m: 20, latency_last_30m: 900 }),
      ep("b", [], { pricing: { prompt: "0.000001", completion: "0.000002" }, throughput_last_30m: 90, latency_last_30m: 1500 }),
    ];
    expect(sortEndpoints(eps, "price").map((e) => e.tag)).toEqual(["b", "a"]);
    expect(sortEndpoints(eps, "throughput").map((e) => e.tag)).toEqual(["b", "a"]);
    expect(sortEndpoints(eps, "latency").map((e) => e.tag)).toEqual(["a", "b"]);
    const s = setList(defaultParamState(), "provider.order", ["zzz"]);
    expect(routingNote(s, "provider.order", eps)).toMatch(/None of these providers/);
    expect(routingNote(setList(s, "provider.order", ["a", "zzz"]), "provider.order", eps)).toBe("Not serving this model: zzz");
  });

  it("max tokens slider limit prefers endpoints, then the model", () => {
    expect(maxTokensLimit(undefined, [ep("a", [], { max_completion_tokens: 8000 }), ep("b", [], { max_completion_tokens: 64000 })])).toBe(64000);
    expect(maxTokensLimit(model({ top_provider: { max_completion_tokens: 4096 } }), null)).toBe(4096);
    expect(maxTokensLimit(undefined, null)).toBe(32768);
  });
});

describe("section filtering by provider kind and support level", () => {
  const groupsFor = (kind: ProviderKind | undefined, m?: ModelInfo, endpoints: Endpoint[] | null = null) =>
    advancedModel(defaultParamState(), { kind, model: m, endpoints }).groups.map((g) => g.group);

  it("OpenRouter-only groups disappear for an Ollama model", () => {
    const or = groupsFor("openrouter", model({ params: null }));
    expect(or).toEqual(expect.arrayContaining(["OpenRouter", "Provider Routing"]));
    const ol = groupsFor("ollama", model({ params: null }));
    expect(ol).not.toContain("OpenRouter");
    expect(ol).not.toContain("Provider Routing");
    expect(ol).not.toContain("Max Price");
    expect(ol).toContain("Local");
    expect(groupsFor("anthropic", model({ params: null }))).toContain("Anthropic");
    expect(groupsFor("groq", model({ params: null }))).toContain("Groq");
    // groups keep GROUPS order
    const idx = or.map((g) => (GROUPS as readonly string[]).indexOf(g));
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  it("Advanced excludes basic-tier specs and (for OpenRouter) the Providers-section controls", () => {
    const adv = advancedModel(defaultParamState(), { kind: "openrouter", model: model(), endpoints: null });
    const keys = adv.groups.flatMap((g) => g.items.map((i) => i.spec.key));
    expect(keys).not.toContain("temperature");
    expect(keys).not.toContain("max_tokens");
    for (const k of PROVIDER_SECTION_KEYS) expect(keys).not.toContain(k);
    expect(keys).toContain("provider.order");
    expect(adv.total).toBe(keys.length);
  });

  it("unsupported params are hidden unless set; filtering or 'show unsupported' reveals them", () => {
    const m = model({ params: ["temperature", "maxTokens"] });
    const ctx = { kind: "openai" as ProviderKind, model: m, endpoints: null };
    const base = advancedModel(defaultParamState(), ctx);
    const keys = base.groups.flatMap((g) => g.items.map((i) => i.spec.key));
    expect(keys).not.toContain("top_p");
    expect(base.hidden).toBeGreaterThan(0);
    const set = advancedModel(setParam(defaultParamState(), "top_p", 0.5), ctx);
    expect(set.groups.flatMap((g) => g.items.map((i) => i.spec.key))).toContain("top_p");
    expect(set.changed).toBe(1);
    const shown = advancedModel(defaultParamState(), ctx, { showUnsupported: true });
    expect(shown.groups.flatMap((g) => g.items.map((i) => i.spec.key))).toContain("top_p");
    const filtered = advancedModel(defaultParamState(), ctx, { query: "top p" });
    expect(filtered.groups.flatMap((g) => g.items.map((i) => i.spec.key))).toEqual(["top_p"]);
  });

  it("unknown-capability models show common params", () => {
    const unknown = { ...model(), caps: defaultCaps() };
    const adv = advancedModel(defaultParamState(), { kind: "openai", model: unknown, endpoints: null });
    const keys = adv.groups.flatMap((g) => g.items.map((i) => i.spec.key));
    expect(keys).toEqual(expect.arrayContaining(["top_p", "seed", "stop"]));
    expect(keys).not.toContain("provider.order");
  });

  it("partial endpoint support reads as 'n/m providers'", () => {
    const eps = [ep("a", ["top_k", "temperature"]), ep("b", ["temperature"])];
    const spec = PARAMS.find((p) => p.key === "top_k")!;
    const s = supportOf(spec, { kind: "openrouter", model: model(), endpoints: eps });
    expect(s.level).toBe("partial");
    expect(partialText(s)).toBe("1/2 providers");
    expect(partialText(supportOf(PARAMS.find((p) => p.key === "temperature")!, { kind: "openrouter", model: model(), endpoints: eps }))).toBeNull();
  });

  it("Basics hide reasoning for non-reasoning models and keep it for reasoning ones", () => {
    const plain = basicSpecs(defaultParamState(), { kind: "openai", model: model({ params: ["temperature", "maxTokens", "reasoning"] }), endpoints: null }).map((x) => x.spec.key);
    expect(plain).not.toContain("reasoning.effort");
    const r = basicSpecs(defaultParamState(), { kind: "openai", model: model({ params: ["temperature", "maxTokens", "reasoning"], reasoning: true }), endpoints: null }).map((x) => x.spec.key);
    expect(r).toContain("reasoning.effort");
    expect(r).toContain("temperature");
    // web search engine is OpenRouter-scoped
    expect(r).not.toContain("plugin.web.engine");
  });

  it("provider kind lookup and JSON paths", () => {
    expect(kindOfProvider("my-vllm", [{ id: "my-vllm", kind: "openai-compatible", label: "vLLM", enabled: true }])).toBe("openai-compatible");
    expect(kindOfProvider("groq", [])).toBe("groq");
    expect(kindOfProvider("nope", [])).toBeUndefined();
    expect(jsonPath(PARAMS.find((p) => p.key === "plugin.web.engine")!)).toBe("plugins[web].engine");
    expect(jsonPath(PARAMS.find((p) => p.key === "model_suffix")!)).toBe("model:<suffix>");
    expect(jsonPath(PARAMS.find((p) => p.key === "provider.order")!)).toBe("provider.order");
  });

  it("dynamic options: providers from endpoints first, quantizations offered first", () => {
    const eps = [ep("deepinfra/turbo", [], { quantization: "fp8" }), ep("together", [], { quantization: "fp16" })];
    const providers = optionsFor(PARAMS.find((p) => p.key === "provider.order")!, {
      endpoints: eps,
      orProviders: [{ name: "Together", slug: "together" }, { name: "Groq", slug: "groq" }],
      models: [],
      state: defaultParamState(),
    });
    expect(providers.map((o) => o.value)).toEqual(["deepinfra/turbo", "together", "groq"]);
    expect(providers[2].dim).toBe(true);
    const quants = optionsFor(PARAMS.find((p) => p.key === "provider.quantizations")!, { endpoints: eps, orProviders: [], models: [], state: defaultParamState() });
    expect(quants.slice(0, 2).map((o) => o.value).sort()).toEqual(["fp16", "fp8"]);
  });
});

describe("inherited instructions", () => {
  const part = (source: ContextPart["source"], editTarget: ContextPart["editTarget"], label = source): ContextPart => ({ source, label, tokens: 10, editTarget, preview: "…" });

  it("keeps send order and leaves out the conversation's own box", () => {
    const parts = [
      part("agent", null),
      part("agents-md", { kind: "file", path: "C:\\w\\AGENTS.md" }),
      part("workspace", { kind: "workspace", path: "C:\\w" }),
      part("project", { kind: "project", projectId: "p1" }),
      part("memory", { kind: "library", tab: "memory" }),
      part("assistant", { kind: "assistant", assistantId: "a1" }),
      part("conversation", { kind: "conversation" }),
      part("plan", null),
    ];
    expect(inheritedParts(parts).map((p) => p.source)).toEqual(["agent", "agents-md", "workspace", "project", "memory", "assistant", "plan"]);
  });

  it("maps every edit target", () => {
    expect(editActionFor(null)).toBeNull();
    expect(editActionFor({ kind: "settings", section: "agent", anchor: "agentInstructions" })).toMatchObject({ kind: "settings", section: "agent", anchor: "agentInstructions" });
    expect(editActionFor({ kind: "settings", section: "chat-defaults" })).toEqual({ kind: "settings", section: "chat-defaults", label: "Edit in Settings" });
    expect(editActionFor({ kind: "workspace", path: "C:\\w" })).toMatchObject({ kind: "workspace", path: "C:\\w" });
    expect(editActionFor({ kind: "project", projectId: "p1" })).toMatchObject({ kind: "project", projectId: "p1" });
    expect(editActionFor({ kind: "assistant", assistantId: "a1" })).toMatchObject({ kind: "library", tab: "assistants", itemId: "a1" });
    expect(editActionFor({ kind: "library", tab: "memory" })).toMatchObject({ kind: "library", tab: "memory" });
    expect(editActionFor({ kind: "file", path: "C:\\w\\AGENTS.md" })).toMatchObject({ kind: "file", path: "C:\\w\\AGENTS.md", label: "Open file" });
    expect(editActionFor({ kind: "conversation" })).toMatchObject({ kind: "conversation" });
  });

  it("parses pane.tune arguments", () => {
    expect(parseTuneSection("instructions")).toBe("instructions");
    expect(parseTuneSection(" Raw ")).toBe("raw");
    expect(parseTuneSection("system prompt")).toBe("instructions");
    expect(parseTuneSection("")).toBeNull();
    expect(parseTuneSection("bogus")).toBeNull();
  });
});

describe("info pane helpers", () => {
  it("context bars are shares of the model context", () => {
    const b: ContextBreakdown = {
      parts: [{ source: "agent", label: "Agent instructions", tokens: 1000, editTarget: null, preview: "" }],
      toolsTokens: 3000,
      messagesTokens: 6000,
      totalTokens: 10000,
      contextLength: 100000,
    };
    const s = contextSummary(b);
    expect(s.bars.map((x) => x.key)).toEqual(["0:agent", "tools", "messages"]);
    expect(s.bars[0].share).toBeCloseTo(0.01);
    expect(s.used).toBeCloseTo(0.1);
    const unknown = contextSummary({ ...b, contextLength: undefined });
    expect(unknown.used).toBeNull();
    expect(unknown.bars[2].share).toBeCloseTo(0.6);
  });

  it("aggregates replies by model across branches", () => {
    const msg = (id: string, role: ChatMessage["role"], stats?: ChatMessage["stats"], extra: Partial<ChatMessage> = {}): ChatMessage =>
      ({ id, convId: "c", parentId: null, seq: 0, role, content: "", createdAt: 0, stats, ...extra }) as ChatMessage;
    const st = aggregateStats([
      msg("u1", "user"),
      msg("a1", "assistant", { ref: "openrouter:x/a", promptTokens: 100, completionTokens: 50, cost: 0.01, ttftMs: 500 }),
      msg("a2", "assistant", { ref: "openrouter:x/a", promptTokens: 200, completionTokens: 10, cost: 0.02, costEstimated: true, ttftMs: 1500 }),
      msg("a3", "assistant", { ref: "ollama:llama3", promptTokens: 10, completionTokens: 10 }),
      msg("t1", "tool"),
      msg("n1", "system", undefined, { notice: true }),
      msg("p1", "assistant", undefined, { pending: true }),
    ]);
    expect(st.replies).toBe(3);
    expect(st.userMessages).toBe(1);
    expect(st.toolCalls).toBe(1);
    expect(st.byModel[0]).toMatchObject({ ref: "openrouter:x/a", replies: 2, promptTokens: 300, completionTokens: 60, estimated: true, hasCost: true });
    expect(st.byModel[0].cost).toBeCloseTo(0.03);
    expect(st.byModel[1]).toMatchObject({ ref: "ollama:llama3", hasCost: false });
    expect(st.avgTtftMs).toBe(1000);
    expect(st.cost).toBeCloseTo(0.03);
  });
});
